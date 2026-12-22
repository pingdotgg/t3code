import { describe, expect, it } from "@effect/vitest";
import {
  BranchIssueError,
  GitCommandError,
  SourceControlProviderKind,
  SourceControlProviderError,
  type BranchIssue,
  type BranchIssueDetail,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Git from "../vcs/GitVcsDriver.ts";
import * as Providers from "./SourceControlProviderRegistry.ts";
import * as Service from "./BranchIssueService.ts";
import type * as Provider from "@t3tools/source-control-core/server/SourceControlProvider";

const first = "https://github.com/acme/app/issues/1";
const second = "https://github.com/acme/app/issues/2";
const target = { cwd: "/repo", branch: "feature/issues" };
const detail: BranchIssueDetail = {
  title: "Fix the thing",
  state: "open",
  body: "Description",
  bodyFormat: "markdown",
};

function setup(
  options: {
    failUrl?: string;
    remote?: boolean;
    remoteList?: boolean;
    failUnlink?: boolean;
    provider?: "github" | "meituan";
    published?: boolean;
    remotePublished?: boolean;
    fetchRefspecs?: string;
    fetchRefspecsExitCode?: number;
    remoteProbeStalled?: boolean;
    issueListStalled?: boolean;
    issueReadStalled?: boolean;
    detail?: BranchIssueDetail;
    onRead?: (url: string) => void;
    onExecute?: (input: Git.ExecuteGitInput) => void;
  } = {},
) {
  const kind = SourceControlProviderKind.make(options.provider ?? "github");
  const config = new Map<string, string>();
  const writes: string[] = [];
  const operations: string[] = [];
  const remoteIssues = new Map<string, BranchIssue>();
  const capability: NonNullable<Provider.SourceControlProvider["Service"]["issues"]> = {
    ...(options.issueListStalled
      ? { list: () => Effect.never }
      : options.remoteList
        ? { list: () => Effect.sync(() => [...remoteIssues.values()]) }
        : options.published === false && !options.remotePublished
          ? { list: () => Effect.die("Unpublished branches must not query remote issues") }
          : {}),
    read: ({ cwd, issue }) => {
      options.onRead?.(issue.url);
      if (options.issueReadStalled) return Effect.never;
      return issue.url === options.failUrl
        ? Effect.fail(
            new SourceControlProviderError({
              provider: kind,
              cwd,
              operation: "readIssue",
              detail: "Unavailable",
            }),
          )
        : Effect.succeed(options.detail ?? detail);
    },
    ...(options.remote
      ? {
          update: ({ issue, action }) =>
            action === "disassociate" && options.failUnlink
              ? Effect.fail(
                  new SourceControlProviderError({
                    provider: kind,
                    cwd: target.cwd,
                    operation: "update",
                    detail: "Workflow restricted",
                  }),
                )
              : Effect.sync(() => {
                  writes.push(issue.url);
                  if (options.remoteList) {
                    if (action === "associate") {
                      remoteIssues.set(issue.url, {
                        ...issue,
                        title: detail.title,
                        state: detail.state,
                        association: "remote",
                      });
                    } else {
                      remoteIssues.delete(issue.url);
                    }
                  }
                }),
        }
      : {}),
  };
  const layer = Service.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provide(
      Layer.mock(Git.GitVcsDriver)({
        listLocalBranchNames: () => Effect.succeed([target.branch, "unlinked"]),
        remoteBranchExists: () => Effect.succeed(options.published ?? true),
        execute: (input) => {
          const { cwd, operation, timeoutMs } = input;
          operations.push(operation);
          options.onExecute?.(input);
          if (operation === "BranchIssueService.fetchRefspecs") {
            return Effect.succeed({
              stdout: options.fetchRefspecs ?? "",
              stderr: "",
              exitCode: ChildProcessSpawner.ExitCode(
                options.fetchRefspecsExitCode ?? (options.fetchRefspecs === undefined ? 1 : 0),
              ),
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          if (options.remoteProbeStalled) {
            return Effect.sleep(timeoutMs ?? 30_000).pipe(
              Effect.andThen(
                new GitCommandError({
                  cwd,
                  operation,
                  command: "git",
                  detail: "Git command timed out.",
                }),
              ),
            );
          }
          return Effect.succeed({
            stdout: options.remotePublished ? "abc\trefs/heads/feature/issues\n" : "",
            stderr: "",
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        },
        readConfigValue: (_cwd, key) => Effect.sync(() => config.get(key) ?? null),
        writeConfigValue: ({ key, value }) =>
          Effect.sync(() => {
            config.set(key, value);
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(Providers.SourceControlProviderRegistry)({
        resolveLink: () => Effect.undefined,
        resolveHandle: ({ cwd }) =>
          Effect.succeed({
            provider: {
              kind,
              issues: capability,
            } as Provider.SourceControlProvider["Service"],
            context: {
              provider: {
                kind,
                name: "GitHub",
                baseUrl: "https://github.com",
              },
              remoteName: "origin",
              remoteUrl:
                cwd === "/other" ? "https://github.com/other/app" : "git@github.com:acme/app.git",
            },
          }),
      }),
    ),
  );
  return { layer, config, writes, operations };
}

describe("branch issue associations", () => {
  it.effect("refreshes local issue metadata and keeps unavailable issues removable", () =>
    Effect.gen(function* () {
      const options: Parameters<typeof setup>[0] = {};
      const fixture = setup(options);
      yield* Effect.gen(function* () {
        const service = yield* Service.BranchIssueService;
        yield* service.update({ ...target, action: "associate", urls: [first] });
        options.detail = { ...detail, title: "Renamed", state: "closed" };
        expect((yield* service.list(target)).issues[0]).toMatchObject({
          title: "Renamed",
          state: "closed",
        });
        options.failUrl = first;
        yield* TestClock.adjust("61 seconds");
        expect((yield* service.list(target)).issues[0]).toMatchObject({
          url: first,
          title: detail.title,
          state: detail.state,
        });
        expect((yield* service.read({ ...target, url: first }).pipe(Effect.flip)).reason).toBe(
          "unavailable",
        );
        yield* service.update({ ...target, action: "disassociate", urls: [first] });
        expect((yield* service.list(target)).issues).toEqual([]);
        yield* service.update({ ...target, action: "associate", urls: [second] });
        expect((yield* service.list(target)).issues[0]?.url).toBe(second);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );
  it.effect("recognizes a published branch missing from narrow local tracking refs", () =>
    Effect.gen(function* () {
      const service = yield* Service.BranchIssueService;
      expect(yield* service.list(target)).toMatchObject({ published: true });
      yield* service.update({ ...target, action: "associate", urls: [first] });
    }).pipe(Effect.provide(setup({ published: false, remotePublished: true }).layer)),
  );
  it.effect("reports a stalled remote branch probe after five seconds and can retry", () => {
    const options = { published: false, remotePublished: true, remoteProbeStalled: false };
    return Effect.gen(function* () {
      const service = yield* Service.BranchIssueService;
      yield* service.update({ ...target, action: "associate", urls: [first] });
      options.remoteProbeStalled = true;

      const query = yield* service
        .list(target)
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("5 seconds");
      expect(query.pollUnsafe()).toBeDefined();
      expect(yield* Fiber.join(query)).toMatchObject({ reason: "unavailable" });

      options.remoteProbeStalled = false;
      const result = yield* service.list(target);
      expect(result.published).toBe(true);
      expect(result.issues.map((issue) => issue.url)).toEqual([first]);
    }).pipe(Effect.provide(setup(options).layer));
  });
  it.effect("bounds the full query when the issue provider stalls", () =>
    Effect.gen(function* () {
      const service = yield* Service.BranchIssueService;
      const query = yield* service
        .list(target)
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("10 seconds");
      expect(query.pollUnsafe()).toBeDefined();
      expect(yield* Fiber.join(query)).toMatchObject({ reason: "unavailable" });
    }).pipe(Effect.provide(setup({ provider: "meituan", issueListStalled: true }).layer)),
  );
  it.effect("returns saved GitHub issues within the query budget when metadata stalls", () => {
    const options = { issueReadStalled: false };
    return Effect.gen(function* () {
      const service = yield* Service.BranchIssueService;
      yield* service.update({ ...target, action: "associate", urls: [first] });
      options.issueReadStalled = true;

      const query = yield* service.list(target).pipe(Effect.result, Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      expect(query.pollUnsafe()).toBeDefined();
      expect(yield* Fiber.join(query)).toMatchObject({
        _tag: "Success",
        success: {
          published: true,
          issues: [{ url: first, title: detail.title, state: detail.state, association: "local" }],
        },
      });

      yield* service.update({ ...target, action: "disassociate", urls: [first] });
      expect((yield* service.list(target)).issues).toEqual([]);
    }).pipe(Effect.provide(setup(options).layer));
  });
  it.effect("does not query or associate an unpublished branch", () =>
    Effect.gen(function* () {
      const service = yield* Service.BranchIssueService;
      expect(yield* service.list(target)).toMatchObject({ published: false, issues: [] });
      const error = yield* service
        .update({ ...target, action: "associate", urls: [first] })
        .pipe(Effect.flip);
      expect(error.reason).toBe("unpublished");
    }).pipe(Effect.provide(setup({ published: false }).layer)),
  );
  it.effect("retains a MEP association when its workflow refuses unlinking", () =>
    Effect.gen(function* () {
      const url = "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/456";
      const service = yield* Service.BranchIssueService;
      yield* service.update({ ...target, action: "associate", urls: [url] });
      const error = yield* service
        .update({ ...target, action: "disassociate", urls: [url] })
        .pipe(Effect.flip);
      expect(error.reason).toBe("unlink-failed");
      expect((yield* service.list(target)).issues.map((issue) => issue.url)).toEqual([url]);
    }).pipe(Effect.provide(setup({ remote: true, provider: "meituan", failUnlink: true }).layer)),
  );
  it.effect(
    "deduplicates canonical links, shares checkouts, isolates branches and repositories, and unlinks",
    () =>
      Effect.gen(function* () {
        const fixture = setup();
        yield* Effect.gen(function* () {
          const service = yield* Service.BranchIssueService;
          yield* service.update({
            ...target,
            action: "associate",
            urls: [first, `${first}?view=1`],
          });
          expect(
            (yield* service.list({ ...target, cwd: "/worktree" })).issues.map((issue) => issue.url),
          ).toEqual([first]);
          expect((yield* service.list({ ...target, branch: "another" })).issues).toEqual([]);
          expect((yield* service.list({ ...target, cwd: "/other" })).issues).toEqual([]);
          expect(yield* service.branches({ cwd: target.cwd, url: first })).toEqual([
            { name: target.branch, linked: true },
            { name: "unlinked", linked: false },
          ]);
          yield* service.update({ ...target, action: "disassociate", urls: [first] });
          expect((yield* service.list(target)).issues).toEqual([]);
          expect(
            (yield* service.branches({ cwd: target.cwd, url: first })).every(
              (branch) => !branch.linked,
            ),
          ).toBe(true);
          expect(fixture.writes).toEqual([]);
          expect([...fixture.config.values()].join()).not.toContain(detail.body);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("rejects multiple issues before writing and preserves the existing association", () =>
    Effect.gen(function* () {
      const fixture = setup({ failUrl: second });
      yield* Effect.gen(function* () {
        const service = yield* Service.BranchIssueService;
        const invalid = yield* service
          .update({
            ...target,
            action: "associate",
            urls: [first, "https://mep.sankuai.com/app/ones/space/1/workItem/devtask/detail/2"],
          })
          .pipe(Effect.flip);
        expect(invalid).toBeInstanceOf(BranchIssueError);
        expect(fixture.config.size).toBe(0);
        const limitError = yield* service
          .update({ ...target, action: "associate", urls: [first, second] })
          .pipe(Effect.flip);
        expect(limitError.reason).toBe("issue-limit");
        expect(fixture.config.size).toBe(0);
        yield* service.update({ ...target, action: "associate", urls: [first] });
        expect(
          (yield* service
            .update({ ...target, action: "associate", urls: [second] })
            .pipe(Effect.flip)).reason,
        ).toBe("issue-limit");
        expect((yield* service.list(target)).issues.map((issue) => issue.url)).toEqual([first]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("allows only one simultaneous association", () =>
    Effect.gen(function* () {
      const service = yield* Service.BranchIssueService;
      const results = yield* Effect.forEach(
        [first, second],
        (url) =>
          service.update({ ...target, action: "associate", urls: [url] }).pipe(Effect.result),
        { concurrency: "unbounded" },
      );
      expect(results.filter((result) => result._tag === "Success")).toHaveLength(1);
      expect((yield* service.list(target)).issues).toHaveLength(1);
    }).pipe(Effect.provide(setup().layer)),
  );

  it.effect("performs remote association and disassociation through the provider", () =>
    Effect.gen(function* () {
      const fixture = setup({ remote: true });
      yield* Effect.gen(function* () {
        const service = yield* Service.BranchIssueService;
        yield* service.update({ ...target, action: "associate", urls: [first] });
        yield* service.update({ ...target, action: "associate", urls: [first] });
        expect((yield* service.list(target)).issues[0]?.association).toBe("remote");
        yield* service.update({ ...target, action: "disassociate", urls: [first] });
        expect((yield* service.list(target)).issues).toEqual([]);
        expect(fixture.writes).toEqual([first, first]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "caches list results for 60 seconds per cwd and branch and shares concurrent reads",
    () => {
      let reads = 0;
      const options: Parameters<typeof setup>[0] = {
        onRead: () => {
          reads++;
        },
      };
      const fixture = setup(options);
      return Effect.gen(function* () {
        const service = yield* Service.BranchIssueService;
        yield* service.update({ ...target, action: "associate", urls: [first] });
        reads = 0;

        const concurrent = yield* Effect.all([service.list(target), service.list(target)], {
          concurrency: "unbounded",
        });
        expect(concurrent.map((result) => result.issues.map((issue) => issue.url))).toEqual([
          [first],
          [first],
        ]);
        expect(reads).toBe(1);
        yield* service.list(target);
        expect(reads).toBe(1);

        expect((yield* service.list({ ...target, cwd: "/worktree" })).issues[0]?.url).toBe(first);
        expect(reads).toBe(2);
        expect((yield* service.list({ ...target, branch: "another" })).issues).toEqual([]);
        expect(reads).toBe(2);

        yield* TestClock.adjust("59 seconds");
        yield* service.list(target);
        expect(reads).toBe(2);
        yield* TestClock.adjust("2 seconds");
        yield* service.list(target);
        expect(reads).toBe(3);

        yield* service.update({ ...target, action: "disassociate", urls: [first] });
        expect((yield* service.list(target)).issues).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    },
  );

  it.effect("skips ls-remote on unpublished branches with standard wildcard fetch refspecs", () =>
    Effect.gen(function* () {
      for (const scenario of [
        { fetchRefspecs: "+refs/heads/*:refs/remotes/origin/*\n" },
        { fetchRefspecs: "  refs/heads/*:refs/remotes/origin/*  \n" },
        {
          fetchRefspecs: "+refs/heads/*:refs/remotes/origin/*\n",
          branchRemote: "origin",
          branchMerge: "refs/heads/main",
        },
      ]) {
        const fixture = setup({
          published: false,
          remotePublished: true,
          fetchRefspecs: scenario.fetchRefspecs,
        });
        if (scenario.branchRemote) {
          fixture.config.set(`branch.${target.branch}.remote`, scenario.branchRemote);
        }
        if (scenario.branchMerge) {
          fixture.config.set(`branch.${target.branch}.merge`, scenario.branchMerge);
        }
        const result = yield* Effect.gen(function* () {
          const service = yield* Service.BranchIssueService;
          return yield* service.list(target);
        }).pipe(Effect.provide(fixture.layer));
        expect(result).toMatchObject({ published: false, issues: [] });
        expect(fixture.operations).toEqual(["BranchIssueService.fetchRefspecs"]);
      }
    }),
  );

  it.effect(
    "probes ls-remote when fetch refspecs are negative, narrow, or branch tracks the remote",
    () =>
      Effect.gen(function* () {
        for (const scenario of [
          { fetchRefspecs: "+refs/heads/*:refs/remotes/origin/*\n^refs/heads/feature/*\n" },
          { fetchRefspecs: "+refs/heads/main:refs/remotes/origin/main\n" },
          { fetchRefspecs: "+refs/heads/*:refs/remotes/origin/*\n", branchRemote: "origin" },
          {
            fetchRefspecs: "+refs/heads/*:refs/remotes/origin/*\n",
            branchRemote: "origin",
            branchMerge: `refs/heads/${target.branch}`,
          },
        ]) {
          const fixture = setup({
            published: false,
            remotePublished: true,
            fetchRefspecs: scenario.fetchRefspecs,
          });
          if (scenario.branchRemote) {
            fixture.config.set(`branch.${target.branch}.remote`, scenario.branchRemote);
          }
          if (scenario.branchMerge) {
            fixture.config.set(`branch.${target.branch}.merge`, scenario.branchMerge);
          }
          const result = yield* Effect.gen(function* () {
            const service = yield* Service.BranchIssueService;
            return yield* service.list(target);
          }).pipe(Effect.provide(fixture.layer));
          expect(result).toMatchObject({ published: true });
          expect(fixture.operations).toContain("BranchIssueService.isPublished");
        }
      }),
  );

  it.effect(
    "keeps probing in list after explicit associate on standard wildcard repos missing a tracking ref",
    () => {
      const options: Parameters<typeof setup>[0] = {
        published: false,
        remotePublished: true,
        fetchRefspecs: "+refs/heads/*:refs/remotes/origin/*\n",
      };
      const fixture = setup(options);
      return Effect.gen(function* () {
        const service = yield* Service.BranchIssueService;
        yield* service.update({ ...target, action: "associate", urls: [first] });
        fixture.operations.length = 0;

        const listed = yield* service.list(target);
        expect(listed).toMatchObject({ published: true });
        expect(listed.issues.map((issue) => issue.url)).toEqual([first]);
        expect(fixture.operations).toEqual(["BranchIssueService.isPublished"]);

        options.remotePublished = false;
        fixture.operations.length = 0;
        yield* TestClock.adjust("61 seconds");
        expect(yield* service.list(target)).toMatchObject({ published: false, issues: [] });
        expect(fixture.operations).toEqual(["BranchIssueService.isPublished"]);

        fixture.operations.length = 0;
        yield* TestClock.adjust("61 seconds");
        expect(yield* service.list(target)).toMatchObject({ published: false, issues: [] });
        expect(fixture.operations).toEqual(["BranchIssueService.fetchRefspecs"]);
      }).pipe(Effect.provide(fixture.layer));
    },
  );

  it.effect(
    "skips redundant issue detail reads and git config writes for remote-backed providers",
    () => {
      let reads = 0;
      const url = "https://mep.sankuai.com/app/ones/space/123/workItem/requirement/detail/456";
      const fixture = setup({
        remote: true,
        remoteList: true,
        provider: "meituan",
        onRead: () => {
          reads++;
        },
      });
      return Effect.gen(function* () {
        const service = yield* Service.BranchIssueService;
        yield* service.update({ ...target, action: "associate", urls: [url] });
        expect(reads).toBe(0);
        expect(fixture.writes).toEqual([url]);
        expect(fixture.config.size).toBe(0);
        expect((yield* service.list(target)).issues.map((issue) => issue.url)).toEqual([url]);

        yield* service.update({ ...target, action: "disassociate", urls: [url] });
        expect((yield* service.list(target)).issues).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    },
  );
});
