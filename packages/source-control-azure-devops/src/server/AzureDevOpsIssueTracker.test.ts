import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as Layer from "effect/Layer";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsIssueTracker from "./AzureDevOpsIssueTracker.ts";

const encode = (value: unknown) => JSON.stringify(value);

const WORK_ITEM = {
  id: 7,
  url: "https://dev.azure.com/acme/_apis/wit/workItems/7",
  fields: {
    "System.Title": "Composer loses focus",
    "System.State": "Shipped",
    "System.CreatedDate": "2026-07-01T00:00:00Z",
    "System.ChangedDate": "2026-07-03T00:00:00Z",
    "Microsoft.VSTS.Common.ClosedDate": "2026-07-03T00:00:00Z",
    "System.CreatedBy": { uniqueName: "octo@acme.test", displayName: "Octo Cat" },
    "System.AssignedTo": "Theo <theo@acme.test>",
    "System.Tags": "bug; ui; bug",
    "System.TeamProject": "Web App",
    "System.WorkItemType": "Bug",
    "System.CommentCount": 2,
    "System.Description": "<p>Typing drops focus.</p>",
  },
  relations: [
    { rel: "ArtifactLink", url: "vstfs:///Git/PullRequestId/p-guid%2Fr-guid%2F50" },
    { rel: "System.LinkTypes.Related", url: "https://dev.azure.com/acme/_apis/wit/workItems/8" },
  ],
};

/** A custom process: "Shipped" is finished only because its category says so. */
const WORK_ITEM_TYPES = {
  value: [
    // Another type's workflow, which a Bug cannot be moved through.
    { name: "Epic", states: [{ name: "Funded", category: "Proposed" }] },
    {
      name: "Bug",
      states: [
        { name: "Active", category: "InProgress" },
        { name: "Shipped", category: "Completed" },
      ],
    },
  ],
};

/** Every `az` command the detail read runs, told apart by its first few arguments. */
function answer(args: ReadonlyArray<string>): string {
  const resource = args[args.indexOf("--resource") + 1];
  if (args[0] === "boards") return encode(WORK_ITEM);
  if (resource === "workitemtypes") return encode(WORK_ITEM_TYPES);
  if (args[0] === "repos") {
    return encode({
      pullRequestId: 50,
      title: "fix(web): keep composer focus",
      status: "completed",
      isDraft: false,
      sourceRefName: "refs/heads/fix",
      targetRefName: "refs/heads/main",
      creationDate: "2026-07-02T00:00:00Z",
      closedDate: "2026-07-03T00:00:00Z",
      mergeStatus: "succeeded",
      repository: {
        id: "r-guid",
        name: "web",
        webUrl: "https://dev.azure.com/acme/Web%20App/_git/web",
        project: { id: "p-guid", name: "Web App" },
      },
      createdBy: { uniqueName: "theo@acme.test", displayName: "Theo" },
      description: "",
      reviewers: [],
      _links: { web: { href: "https://dev.azure.com/acme/Web%20App/_git/web/pullrequest/50" } },
    });
  }
  if (resource === "comments") {
    return encode({
      continuationToken: "next-token",
      // Newest first, as `order=desc` answers.
      comments: [
        {
          id: 3,
          text: "Still happening.",
          createdDate: "2026-07-04T00:00:00Z",
          createdBy: { uniqueName: "octo@acme.test" },
        },
        {
          id: 1,
          text: "Repro attached.",
          createdDate: "2026-07-02T00:00:00Z",
          createdBy: { uniqueName: "julius@acme.test", displayName: "Julius" },
          reactions: [
            { type: "like", count: 2, isCurrentUserEngaged: true },
            { type: "dislike", count: 0 },
          ],
        },
        { id: 2, text: "gone", createdDate: "2026-07-02T00:00:00Z", isDeleted: true },
      ],
    });
  }
  if (resource === "updates") {
    return encode({
      value: [
        {
          id: 1,
          revisedDate: "2026-07-01T00:00:00Z",
          fields: { "System.Title": { newValue: "x" } },
        },
        {
          id: 2,
          // The newest revision has not been superseded, which Azure writes as year 9999.
          revisedDate: "9999-01-01T00:00:00Z",
          revisedBy: { uniqueName: "theo@acme.test" },
          fields: {
            "System.ChangedDate": { newValue: "2026-07-03T00:00:00Z" },
            "System.State": { oldValue: "Active", newValue: "Shipped" },
            "System.Tags": { oldValue: "ui", newValue: "bug; ui" },
          },
        },
      ],
    });
  }
  throw new Error(`unexpected az invocation ${args.join(" ")}`);
}

/** A CLI that runs a batch one command at a time, as a host that only knows the `az` launcher does. */
function cli(service: Pick<AzureDevOpsCli.AzureDevOpsCli["Service"], "execute">) {
  return Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
    ...service,
    executeAll: ({ cwd, commands }) =>
      Effect.forEach(commands, (args) => Effect.result(service.execute({ cwd, args }))) as never,
  });
}

function tracker(onExecute: (args: ReadonlyArray<string>, stdin: string | undefined) => string) {
  return AzureDevOpsIssueTracker.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeFileSystem.layer,
        cli({
          execute: ({ args, stdin }) =>
            Effect.succeed(TestSourceControlHost.processOutput(onExecute(args, stdin))),
        }),
      ),
    ),
  );
}

describe("AzureDevOpsIssueTracker", () => {
  it.effect("maps a work item, its conversation and revisions to the neutral issue shape", () =>
    Effect.gen(function* () {
      const seen: string[][] = [];
      const api = yield* tracker((args) => {
        seen.push([...args]);
        return answer(args);
      });
      const issue = yield* api.getIssue({
        cwd: "/w",
        host: "dev.azure.com",
        scope: "acme/Web App",
        key: "7",
      });
      // Every command names the organization rather than detecting it from the checkout.
      for (const args of seen) {
        expect(args).toContain("https://dev.azure.com/acme");
      }
      expect(issue).toMatchObject({
        key: "7",
        displayKey: "#7",
        title: "Composer loses focus",
        url: "https://dev.azure.com/acme/Web%20App/_workitems/edit/7",
        // The project's own state name survives; the category is what the list filters by.
        state: { category: "closed", name: "Shipped" },
        // Its own type's workflow, in Azure's order, not the stock list or another type's.
        states: [
          { category: "open", name: "Active" },
          { category: "closed", name: "Shipped" },
        ],
        author: { login: "octo@acme.test", name: "Octo Cat" },
        assignees: [{ login: "Theo <theo@acme.test>" }],
        labels: [
          { name: "bug", color: null },
          { name: "ui", color: null },
        ],
        commentCount: 2,
        body: "<p>Typing drops focus.</p>",
        commentsCursor: "next-token",
        viewerPermissions: { setState: true, edit: true, labels: true, assignees: true },
      });
      // The first page is the newest comments, handed over oldest first.
      expect(seen.find((args) => args.includes("comments"))).toContain("order=desc");
      expect(issue.comments.map((comment) => comment.id)).toEqual(["1", "3"]);
      expect(issue.comments.slice(0, 1)).toEqual([
        {
          id: "1",
          author: { login: "julius@acme.test", name: "Julius", avatarUrl: null },
          body: "Repro attached.",
          createdAt: "2026-07-02T00:00:00Z",
          url: null,
          reactions: [{ content: "thumbs-up", count: 2, actors: [], viewerHasReacted: true }],
        },
      ]);
      // The first revision is the creation; a state move across the category line is a close.
      expect(issue.events.map((event) => [event.kind, event.detail, event.createdAt])).toEqual([
        ["closed", "Shipped", "2026-07-03T00:00:00Z"],
        ["labeled", "bug", "2026-07-03T00:00:00Z"],
      ]);
      expect(issue.linkedPullRequests).toEqual([
        {
          repository: "Web App/web",
          number: 50,
          title: "fix(web): keep composer focus",
          url: "https://dev.azure.com/acme/Web%20App/_git/web/pullrequest/50",
          state: "merged",
          isDraft: false,
          closesIssue: false,
        },
      ]);
    }),
  );

  it.effect("reads a project's workflow once for details that load together", () =>
    Effect.gen(function* () {
      const typesArrive = yield* Deferred.make<void>();
      const bothWaiting = yield* Deferred.make<void>();
      const reads = { types: 0, updates: 0 };
      const api = yield* AzureDevOpsIssueTracker.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeFileSystem.layer,
            cli({
              execute: ({ args }) => {
                const resource = args[args.indexOf("--resource") + 1];
                if (resource === "workitemtypes") {
                  reads.types += 1;
                  return Deferred.await(typesArrive).pipe(
                    Effect.as(TestSourceControlHost.processOutput(answer(args))),
                  );
                }
                // Each detail asks for its history after it has asked for the workflow.
                const waiting =
                  resource === "updates" && (reads.updates += 1) === 2
                    ? Deferred.succeed(bothWaiting, undefined)
                    : Effect.void;
                return waiting.pipe(Effect.as(TestSourceControlHost.processOutput(answer(args))));
              },
            }),
          ),
        ),
      );
      const detail = api.getIssue({
        cwd: "/w",
        host: "dev.azure.com",
        scope: "acme/Web App",
        key: "7",
      });
      const first = yield* Effect.forkChild(detail);
      const second = yield* Effect.forkChild(detail);
      yield* Deferred.await(bothWaiting);
      yield* Deferred.succeed(typesArrive, undefined);
      const issues = yield* Fiber.joinAll([first, second]);
      expect(issues.map((issue) => issue.states.map((state) => state.name))).toEqual([
        ["Active", "Shipped"],
        ["Active", "Shipped"],
      ]);
      expect(reads.types).toBe(1);
      // Nothing is kept: the next detail reads the workflow as it is then.
      yield* detail;
      expect(reads.types).toBe(2);
    }),
  );

  it.effect("fails a detail on its workflow, then its item, before its comments or history", () =>
    Effect.gen(function* () {
      const broken = new Set<string>();
      const api = yield* AzureDevOpsIssueTracker.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeFileSystem.layer,
            cli({
              execute: ({ args }) => {
                const resource = args[args.indexOf("--resource") + 1] ?? "";
                return broken.has(resource)
                  ? Effect.fail(
                      new AzureDevOpsCli.AzureDevOpsCommandFailedError({
                        operation: "execute",
                        command: "az",
                        cwd: "/w",
                        argumentCount: args.length,
                        cause: `${resource} unavailable`,
                      }),
                    )
                  : Effect.succeed(TestSourceControlHost.processOutput(answer(args)));
              },
            }),
          ),
        ),
      );
      const target = { cwd: "/w", host: "dev.azure.com", key: "7" };
      broken.add("comments").add("updates");
      // Work item 7 is in "Web App", so another project's scope is told it does not exist.
      const elsewhere = yield* Effect.flip(api.getIssue({ ...target, scope: "acme/Other" }));
      expect(elsewhere).toMatchObject({ operation: "getIssue", reason: "not-found" });
      broken.add("workitemtypes");
      const workflow = yield* Effect.flip(api.getIssue({ ...target, scope: "acme/Other" }));
      expect(workflow).toMatchObject({ operation: "getIssue", reason: "failed" });
      expect(workflow.cause).toMatchObject({ cause: "workitemtypes unavailable" });
    }),
  );

  it.effect("reads a Bug's text from Repro Steps when it has no Description", () =>
    Effect.gen(function* () {
      const { "System.Description": _description, ...fields } = WORK_ITEM.fields;
      const bug = {
        ...WORK_ITEM,
        fields: { ...fields, "Microsoft.VSTS.TCM.ReproSteps": "<div>Open the composer.</div>" },
      };
      const writes: Array<string[]> = [];
      const api = yield* tracker((args) => {
        if (args[0] === "boards" && args[2] === "update") writes.push([...args]);
        return args[0] === "boards" ? encode(bug) : answer(args);
      });
      const scope = { cwd: "/w", host: "dev.azure.com", scope: "acme/Web App", key: "7" };
      const issue = yield* api.getIssue(scope);
      expect(issue.body).toBe("<div>Open the composer.</div>");
      yield* api.update!({ ...scope, body: "Close it.", labels: ["ui"] });
      expect(
        writes.map((args) =>
          args.slice(args.indexOf("--id") + 2, args.indexOf("--only-show-errors")),
        ),
      ).toEqual([["--fields", "System.Tags=ui", "Microsoft.VSTS.TCM.ReproSteps=Close it."]]);
    }),
  );

  it.effect("filters open work items by the project's own finished states", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const bodies: string[] = [];
      const hydrated: string[] = [];
      let typeReads = 0;
      let finished = "Shipped";
      let workflowUnavailable = false;
      const api = yield* AzureDevOpsIssueTracker.make.pipe(
        Effect.provide(
          cli({
            execute: ({ args }) => {
              const resource = args[args.indexOf("--resource") + 1];
              if (resource === "workitems") {
                // `az devops invoke` resolves `wit/workitems` to the create route
                // (`.../workitems/${type}`) and fails before sending anything.
                return Effect.fail(
                  new AzureDevOpsCli.AzureDevOpsCommandFailedError({
                    operation: "execute",
                    command: "az",
                    cwd: "/w",
                    argumentCount: args.length,
                    cause: "KeyError: 'type'",
                  }),
                );
              }
              if (resource === "workitemtypes") {
                typeReads += 1;
                if (workflowUnavailable) {
                  return Effect.fail(
                    new AzureDevOpsCli.AzureDevOpsCommandFailedError({
                      operation: "execute",
                      command: "az",
                      cwd: "/w",
                      argumentCount: args.length,
                      cause: "workflow metadata unavailable",
                    }),
                  );
                }
                return Effect.succeed(
                  TestSourceControlHost.processOutput(
                    encode({
                      value: [{ name: "Bug", states: [{ name: finished, category: "Completed" }] }],
                    }),
                  ),
                );
              }
              if (resource !== "wiql" && resource !== "workitemsbatch") {
                return Effect.succeed(TestSourceControlHost.processOutput(answer(args)));
              }
              return fs.readFileString(args[args.indexOf("--in-file") + 1]!).pipe(
                Effect.orDie,
                Effect.map((body) => {
                  if (resource === "wiql") {
                    bodies.push(body);
                    return TestSourceControlHost.processOutput(
                      encode({ workItems: [{ id: 9 }, { id: 7 }, { id: 3 }] }),
                    );
                  }
                  hydrated.push((JSON.parse(body) as { ids: number[] }).ids.join(","));
                  // The page as REST answers it: an envelope, in an order of its own.
                  return TestSourceControlHost.processOutput(
                    encode({ count: 2, value: [WORK_ITEM, { ...WORK_ITEM, id: 9 }] }),
                  );
                }),
              );
            },
          }),
        ),
      );
      const list = api.listIssues({
        cwd: "/w",
        host: "dev.azure.com",
        scope: "acme/Web App",
        state: "open",
        involvement: "mentioned",
        viewer: "octo@acme.test",
        labels: ["o'hare"],
        assignee: "theo@acme.test",
        sort: "created",
        limit: 2,
        cursor: "2026-07-01T00:00:00Z|7",
      });
      const page = yield* list;
      yield* list;
      // The rows come back in WIQL's order, and the cursor is the last one of the page.
      expect(hydrated).toEqual(["9,7", "9,7"]);
      expect(page.items.map((item) => item.key)).toEqual(["9", "7"]);
      expect(page.nextCursor).toBe("2026-07-01T00:00:00Z|7");
      // Each `az` call costs seconds, so a second list reuses the project's states.
      expect(typeReads).toBe(1);
      expect(bodies).toHaveLength(2);
      expect(bodies[1]).toBe(bodies[0]);
      expect(bodies[0]).toContain("AND [System.State] NOT IN ('shipped')");
      const { query } = JSON.parse(bodies[0]!) as { query: string };
      // Mentions cannot be asked for over REST, so the filter sends no clause for them.
      expect(query).not.toContain("@RecentMentions");
      expect(query).toContain(
        " AND [System.Tags] CONTAINS 'o''hare' AND [System.AssignedTo] = 'theo@acme.test'" +
          " AND ([System.CreatedDate] < '2026-07-01T00:00:00Z' OR ([System.CreatedDate] = '2026-07-01T00:00:00Z' AND [System.Id] < 7))" +
          " ORDER BY [System.CreatedDate] DESC, [System.Id] DESC",
      );

      // An explicit refresh rereads the workflow; a failed one keeps the last good states.
      const firstPage = {
        cwd: "/w",
        host: "dev.azure.com",
        scope: "acme/Web App",
        state: "open",
        involvement: "all",
        sort: "updated",
        limit: 2,
      } as const;
      finished = "Released";
      yield* api.listIssues({ ...firstPage, refresh: true });
      expect(typeReads).toBe(2);
      expect(bodies[2]).toContain("AND [System.State] NOT IN ('released')");
      workflowUnavailable = true;
      const refreshError = yield* Effect.flip(api.listIssues({ ...firstPage, refresh: true }));
      expect(refreshError).toMatchObject({ operation: "listIssues", reason: "failed" });
      yield* api.listIssues(firstPage);
      expect(typeReads).toBe(3);
      expect(bodies[3]).toContain("AND [System.State] NOT IN ('released')");
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("names the viewer without a request that a sign-in could refuse", () =>
    Effect.gen(function* () {
      const api = yield* tracker((args) => {
        throw new Error(`unexpected az invocation ${args.join(" ")}`);
      });
      expect(yield* api.getViewer({ cwd: "/w", host: "dev.azure.com" })).toBe("@Me");
    }),
  );

  it.effect("refuses a scope that is not organization/project without a request", () =>
    Effect.gen(function* () {
      let requests = 0;
      const api = yield* tracker(() => {
        requests += 1;
        return "{}";
      });
      const error = yield* Effect.flip(
        api.getIssue({ cwd: "/w", host: "dev.azure.com", scope: "web", key: "7" }),
      );
      expect(error.reason).toBe("failed");
      expect(requests).toBe(0);
    }),
  );

  it.effect("reads a legacy organization's work item and every page of its updates", () =>
    Effect.gen(function* () {
      const seen: string[][] = [];
      const api = yield* tracker((args) => {
        seen.push([...args]);
        if (args[0] === "boards") {
          return encode({
            ...WORK_ITEM,
            url: "https://acme.visualstudio.com/p-guid/_apis/wit/workItems/7",
            relations: [],
          });
        }
        if (args[args.indexOf("--resource") + 1] !== "updates") return answer(args);
        const rename = (id: number) => ({
          id,
          revisedDate: "2026-07-02T00:00:00Z",
          fields: { "System.Title": { oldValue: "a", newValue: `title ${id}` } },
        });
        return encode({
          value: args.includes("$skip=100")
            ? [rename(102)]
            : Array.from({ length: 100 }, (_, index) => rename(index + 2)),
        });
      });
      const issue = yield* api.getIssue({
        cwd: "/w",
        host: "acme.visualstudio.com",
        scope: "Web App",
        key: "7",
      });
      for (const args of seen) {
        expect(args).toContain("https://acme.visualstudio.com");
      }
      expect(issue.url).toBe("https://acme.visualstudio.com/Web%20App/_workitems/edit/7");
      expect(issue.events).toHaveLength(101);
      expect(issue.events.at(-1)?.detail).toBe("title 102");
    }),
  );

  it.effect("refuses a write Azure cannot carry out as asked, without writing", () =>
    Effect.gen(function* () {
      const writes: string[][] = [];
      const api = yield* tracker((args) => {
        if (args[0] === "boards" && args[2] !== "show") writes.push([...args]);
        return answer(args);
      });
      const target = { cwd: "/w", host: "dev.azure.com", key: "7" };
      const own = { ...target, scope: "acme/Web App" };
      // Work item 7 is in "Web App"; an id alone would let another project's scope write to it.
      const elsewhere = { ...target, scope: "acme/Other" };
      const refusals = yield* Effect.all([
        Effect.flip(api.update!({ ...elsewhere, title: "x" })),
        Effect.flip(api.setState!({ ...elsewhere, state: "Active" })),
        Effect.flip(api.update!({ ...own, assignees: ["a@acme.test", "b@acme.test"] })),
        // `az` would send the contents of that file as the tag.
        Effect.flip(api.update!({ ...own, labels: ["@/etc/hostname"] })),
        Effect.flip(api.getIssue({ ...target, scope: "acme/@secrets" })),
        // A stock state and another type's state, neither in this Bug's custom workflow.
        Effect.flip(api.setState!({ ...own, state: "Closed" })),
        Effect.flip(api.setState!({ ...own, state: "Funded" })),
      ]);
      expect(refusals.map((error) => error.reason)).toEqual([
        "not-found",
        "not-found",
        "failed",
        "failed",
        "failed",
        "failed",
        "failed",
      ]);
      expect(writes).toEqual([]);
    }),
  );

  it.effect("moves a work item to a state of its own type, custom ones included", () =>
    Effect.gen(function* () {
      const writes: string[][] = [];
      const api = yield* tracker((args) => {
        if (args[0] === "boards" && args[2] !== "show") writes.push([...args]);
        return answer(args);
      });
      const own = { cwd: "/w", host: "dev.azure.com", scope: "acme/Web App", key: "7" };
      yield* api.setState!({ ...own, state: "Shipped" });
      expect(writes.map((args) => args[args.indexOf("--state") + 1])).toEqual(["Shipped"]);
      // A type that reports no states falls back to the stock workflow, plus where the item is.
      const stock = yield* tracker((args) =>
        args[args.indexOf("--resource") + 1] === "workitemtypes"
          ? encode({ value: [{ name: "Bug" }] })
          : answer(args),
      );
      expect((yield* stock.getIssue(own)).states.map((state) => state.name)).toEqual([
        "New",
        "To Do",
        "Active",
        "Doing",
        "Resolved",
        "Done",
        "Closed",
        "Removed",
        "Shipped",
      ]);
    }),
  );

  it.effect("sends text that starts with @ on stdin, where az reads no file for it", () =>
    Effect.gen(function* () {
      const writes: Array<{ args: string[]; stdin: string | undefined }> = [];
      const api = yield* tracker((args, stdin) => {
        if (args[0] === "boards" && args[2] !== "show") writes.push({ args: [...args], stdin });
        return answer(args);
      });
      const scope = { cwd: "/w", host: "dev.azure.com", scope: "acme/Web App" };
      yield* api.update!({ ...scope, key: "7", title: "@/etc/hostname", body: "@notes" });
      yield* api.create!({
        ...scope,
        title: "@/etc/hostname",
        body: "@notes",
        labels: [],
        assignees: [],
      });
      for (const write of writes) {
        expect(write.args.filter((arg) => arg.startsWith("@") || arg.includes("=@/"))).toEqual([]);
      }
      expect(
        writes.map((write) => [
          write.args[2],
          write.args.find((arg) => arg.endsWith("=@-")),
          write.stdin,
        ]),
      ).toEqual([
        ["update", "--title=@-", "@/etc/hostname"],
        ["update", "--description=@-", "@notes"],
        ["create", "--title=@-", "@/etc/hostname"],
        ["update", "--description=@-", "@notes"],
      ]);
    }),
  );

  it.effect("keeps a failure's own text in the cause, out of the detail a caller reads", () =>
    Effect.gen(function* () {
      const denied = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "makeTempFileScoped",
        pathOrDescriptor: "/private/tmp/secret-dir",
      });
      const api = yield* AzureDevOpsIssueTracker.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(
              FileSystem.FileSystem,
              FileSystem.makeNoop({ makeTempFileScoped: () => Effect.fail(denied) }),
            ),
            Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({}),
          ),
        ),
      );
      const error = yield* Effect.flip(
        api.comment!({
          cwd: "/w",
          host: "dev.azure.com",
          scope: "acme/Web App",
          key: "7",
          body: "x",
        }),
      );
      expect(error.detail).toBe("Could not write the Azure DevOps request body.");
      expect(error.cause).toBe(denied);
    }),
  );
  it.effect("lists team members as assignees when az writes isContainer as null", () =>
    Effect.gen(function* () {
      const api = yield* tracker((args) => {
        if (args.includes("list-member")) {
          // `az devops team list-member` writes the fields it has no value for as null.
          return encode([
            {
              identity: {
                displayName: "Octo Cat",
                uniqueName: "octo@acme.test",
                imageUrl: "https://dev.azure.com/acme/_api/_common/identityImage?id=1",
                isContainer: null,
                inactive: null,
              },
            },
          ]);
        }
        if (args[1] === "team") return encode([{ id: "team-1" }]);
        return encode({ value: [] });
      });
      const candidates = yield* api.listCandidates!({
        cwd: "/w",
        host: "dev.azure.com",
        scope: "acme/Web App",
      });
      expect(candidates.assignees.map((assignee) => assignee.login)).toEqual(["octo@acme.test"]);
    }),
  );
});
