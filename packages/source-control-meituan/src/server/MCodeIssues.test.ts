import { describe, expect, it } from "@effect/vitest";
import { SourceControlProviderKind, parseBranchIssueUrl } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as MCodeCli from "./MCodeCli.ts";
import * as Issues from "./MCodeIssues.ts";

const cwd = "/repo";
const context = {
  provider: {
    kind: SourceControlProviderKind.make("meituan"),
    name: "Meituan Code",
    baseUrl: "https://git.sankuai.com",
  },
  remoteName: "origin",
  remoteUrl: "ssh://git@git.sankuai.com/acme/app.git",
};
const ref = parseBranchIssueUrl(
  "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/456",
)!;

describe("MEP issue adapter", () => {
  it.effect("reads work item fields and existing native branch associations", () =>
    Effect.gen(function* () {
      const issues = yield* Issues.make;
      expect(yield* issues.read({ cwd, issue: ref })).toEqual({
        title: "Improve search",
        state: "In progress",
        body: "<p>Details</p>",
        bodyFormat: "html",
      });
      expect(yield* issues.list({ cwd, branch: "feature/search", context })).toEqual([
        { ...ref, title: "Improve search", state: "In progress", association: "remote" },
      ]);
    }).pipe(
      Effect.provide(
        MCodeCli.layer.pipe(
          Layer.provideMerge(
            TestHost.layer({
              process: {
                run: (input) =>
                  Effect.succeed(
                    TestHost.processOutput(
                      JSON.stringify(
                        input.command === "ones2"
                          ? {
                              name: { displayValue: "Improve search" },
                              state: { displayValue: "In progress" },
                              description: { displayValue: "<p>Details</p>" },
                            }
                          : {
                              issues: [
                                {
                                  id: "456",
                                  name: "Improve search",
                                  state: "In progress",
                                  link: ref.url,
                                },
                              ],
                            },
                      ),
                    ),
                  ),
              },
            }),
          ),
        ),
      ),
    ),
  );

  it.effect(
    "unlinks only the exact branch in this repository and supplies noninteractive CLI flags",
    () =>
      Effect.gen(function* () {
        const calls: Array<{
          readonly args: ReadonlyArray<string>;
          readonly stdin: string | undefined;
          readonly timeoutMs: number | undefined;
        }> = [];
        const issues = yield* Issues.make.pipe(
          Effect.provide(
            MCodeCli.layer.pipe(
              Layer.provideMerge(
                TestHost.layer({
                  process: {
                    run: (input) => {
                      calls.push({
                        args: input.args,
                        stdin: input.stdin,
                        timeoutMs: input.timeoutMs,
                      });
                      return Effect.succeed(
                        TestHost.processOutput(
                          input.args.includes("list")
                            ? `Progress\n${JSON.stringify({
                                total: 4,
                                items: [
                                  {
                                    id: 4,
                                    name: "feature/search",
                                    repoAddress: "ssh://git@other.example/acme/app.git",
                                  },
                                  {
                                    id: 1,
                                    name: "feature/search",
                                    repoAddress: "ssh://git@git.sankuai.com/other/app.git",
                                  },
                                  { id: 2, name: "feature/other", repoAddress: context.remoteUrl },
                                  { id: 3, name: "feature/search", repoAddress: context.remoteUrl },
                                ],
                              })}`
                            : "Success",
                        ),
                      );
                    },
                  },
                }),
              ),
            ),
          ),
        );
        yield* issues.update({
          cwd,
          branch: "feature/search",
          context,
          issue: ref,
          action: "associate",
        });
        yield* issues.update({
          cwd,
          branch: "feature/search",
          context,
          issue: ref,
          action: "disassociate",
        });
        expect(calls[0]).toEqual({
          args: [
            "branch",
            "associate",
            "-i",
            "456",
            "-s",
            "123",
            "--repo",
            context.remoteUrl,
            "--branch-name",
            "feature/search",
            "--yes",
            "--json",
          ],
          stdin: "",
          timeoutMs: 30_000,
        });
        expect(calls.filter((call) => call.args.includes("disassociate"))).toHaveLength(1);
        expect(calls[2]).toEqual({
          args: [
            "branch",
            "disassociate",
            "-i",
            "456",
            "-s",
            "123",
            "--branch-id",
            "3",
            "--yes",
            "--json",
          ],
          stdin: "",
          timeoutMs: 30_000,
        });
        expect(yield* issues.branches({ cwd, context, issue: ref })).toEqual([
          "feature/other",
          "feature/search",
        ]);
      }),
  );

  it.effect("refreshes cached branch associations after an update", () => {
    const ref2 = parseBranchIssueUrl(
      "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/789",
    )!;
    let linked = [{ id: "456", name: "feature/search", state: "In progress", link: ref.url }];
    let branchViews = 0;
    return Effect.gen(function* () {
      const issues = yield* Issues.make;
      expect(
        (yield* issues.list({ cwd, branch: "feature/search", context })).map((i) => i.id),
      ).toEqual(["456"]);
      yield* issues.update({
        cwd,
        branch: "feature/search",
        context,
        issue: ref,
        action: "associate",
      });
      expect(
        (yield* issues.list({ cwd, branch: "feature/search", context })).map((i) => i.id),
      ).toEqual(["789"]);
      expect(branchViews).toBe(2);
    }).pipe(
      Effect.provide(
        MCodeCli.layer.pipe(
          Layer.provideMerge(
            TestHost.layer({
              process: {
                run: (input) => {
                  if (input.args.includes("associate")) {
                    linked = [
                      { id: "789", name: "feature/search", state: "In progress", link: ref2.url },
                    ];
                    return Effect.succeed(TestHost.processOutput("Success"));
                  }
                  if (input.args.includes("view")) {
                    branchViews++;
                    return Effect.succeed(
                      TestHost.processOutput(JSON.stringify({ issues: linked })),
                    );
                  }
                  return Effect.succeed(TestHost.processOutput("Success"));
                },
              },
            }),
          ),
        ),
      ),
    );
  });
});
