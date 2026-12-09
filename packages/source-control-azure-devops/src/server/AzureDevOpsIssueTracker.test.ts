/**
 * Child tasks use a WIQL `WorkItemLinks` query, not `System.Parent`, which WIQL does not document.
 * Verified 2026-11-26 against a live org: `[Source].[System.Id] IN (...)` answers
 * `workItemRelations` rows, a `source: null` row per parent and `Hierarchy-Forward` rows per child.
 */
import { describe, expect, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsIssueTracker from "./AzureDevOpsIssueTracker.ts";
import { closedStateNames } from "./azureDevOpsIssueJson.ts";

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
    "System.ChangedBy": { uniqueName: "theo@acme.test", displayName: "Theo" },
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

function tracker(onExecute: (args: ReadonlyArray<string>, stdin: string | undefined) => string) {
  return AzureDevOpsIssueTracker.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeFileSystem.layer,
        Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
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
      // The first revision reads as the creation; a state move across the category line is a
      // close.
      expect(issue.events.map((event) => [event.kind, event.detail, event.createdAt])).toEqual([
        ["created", null, "2026-07-01T00:00:00Z"],
        ["closed", "Shipped", "2026-07-03T00:00:00Z"],
        ["labeled", "bug", "2026-07-03T00:00:00Z"],
      ]);
      // A state change names the state it left, so a surface can show `Active → Shipped`.
      expect(issue.events.map((event) => event.previous)).toEqual([undefined, "Active", undefined]);
      // Who made the latest revision, read from the item itself.
      expect(issue.updatedBy).toEqual({ login: "theo@acme.test", name: "Theo", avatarUrl: null });
      // No Hierarchy-Reverse relation, so no parent and no read for one.
      expect(issue.parent).toBeUndefined();
      expect(seen.some((args) => args.includes("workitemsbatch"))).toBe(false);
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

  it.effect("lists the board's fields: type, priority, parent and board column", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const batches: Array<{ ids: number[]; fields: string[] }> = [];
      const api = yield* AzureDevOpsIssueTracker.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeFileSystem.layer,
            Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
              execute: ({ args }) => {
                const resource = args[args.indexOf("--resource") + 1];
                if (resource === "wiql") {
                  return Effect.succeed(
                    TestSourceControlHost.processOutput(
                      encode({ workItems: [{ id: 7 }, { id: 9 }] }),
                    ),
                  );
                }
                if (resource !== "workitemsbatch") {
                  return Effect.succeed(TestSourceControlHost.processOutput(answer(args)));
                }
                return fs.readFileString(args[args.indexOf("--in-file") + 1]!).pipe(
                  Effect.orDie,
                  Effect.map((body) => {
                    batches.push(JSON.parse(body) as { ids: number[]; fields: string[] });
                    return TestSourceControlHost.processOutput(
                      encode({
                        count: 2,
                        value: [
                          {
                            ...WORK_ITEM,
                            fields: {
                              ...WORK_ITEM.fields,
                              "Microsoft.VSTS.Common.Priority": 2,
                              "System.Parent": 3,
                              "System.BoardColumn": "Code Review",
                            },
                          },
                          {
                            ...WORK_ITEM,
                            id: 9,
                            // A process that redefined them must not drop the row.
                            fields: {
                              ...WORK_ITEM.fields,
                              "Microsoft.VSTS.Common.Priority": "High",
                              "System.Parent": -1,
                              "System.BoardColumn": 4,
                            },
                          },
                        ],
                      }),
                    );
                  }),
                );
              },
            }),
          ),
        ),
      );
      const page = yield* api.listIssues({
        cwd: "/w",
        host: "dev.azure.com",
        scope: "acme/Web App",
        state: "all",
        involvement: "all",
        sort: "updated",
        limit: 10,
      });
      expect(batches[0]?.fields).toEqual(
        expect.arrayContaining([
          "System.WorkItemType",
          "System.BoardColumn",
          "System.Parent",
          "Microsoft.VSTS.Common.Priority",
        ]),
      );
      expect(page.items[0]).toMatchObject({
        key: "7",
        workItemType: "Bug",
        priority: 2,
        parentKey: "3",
        boardColumn: "Code Review",
      });
      expect(page.items[1]?.key).toBe("9");
      expect(page.items[1]).not.toHaveProperty("priority");
      expect(page.items[1]).not.toHaveProperty("parentKey");
      expect(page.items[1]).not.toHaveProperty("boardColumn");
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );

  it.effect("reads each team's board columns and every type's states, once per project", () =>
    Effect.gen(function* () {
      const seen: string[][] = [];
      const api = yield* tracker((args) => {
        seen.push([...args]);
        const area = args[args.indexOf("--area") + 1];
        const resource = args[args.indexOf("--resource") + 1];
        if (area === "core" && resource === "teams") {
          return encode({ value: [{ name: "Web Team" }, { name: "Mobile Team" }] });
        }
        if (area === "work" && resource === "boards") {
          return encode({
            value: [
              { id: "b-epics", name: "Epics" },
              { id: "b-stories", name: "Stories" },
            ],
          });
        }
        if (area === "work" && resource === "columns") {
          // An unreadable answer for one team leaves that team out, not the board.
          if (args.includes("team=Mobile Team")) return "<html>";
          return encode({
            value: [
              { name: "To Do", columnType: "incoming", stateMappings: { Bug: "New" } },
              { name: "Closed", columnType: "outgoing", stateMappings: { Bug: "Closed" } },
            ],
          });
        }
        if (args[0] === "rest") {
          return encode({
            authenticatedUser: { properties: { Account: { $value: "raj.kumar@x.ai" } } },
          });
        }
        return answer(args);
      });
      const scope = { cwd: "/w", host: "dev.azure.com", scope: "acme/Web App" };
      const board = yield* api.getBoard!(scope);
      // The signed-in account comes with it, so the board can mark the viewer's own cards.
      expect(board.viewer).toBe("raj.kumar@x.ai");
      yield* api.getBoard!(scope);
      expect(board.teams).toEqual([
        {
          name: "Web Team",
          columns: [
            { name: "To Do", kind: "incoming", stateMappings: { Bug: "New" } },
            { name: "Closed", kind: "outgoing", stateMappings: { Bug: "Closed" } },
          ],
        },
      ]);
      expect(board.types).toEqual([
        { name: "Epic", states: [{ name: "Funded", category: "proposed" }] },
        {
          name: "Bug",
          states: [
            { name: "Active", category: "in-progress" },
            { name: "Shipped", category: "completed" },
          ],
        },
      ]);
      // Teams, the board list, two column reads, the types and the account; the second call is
      // cached.
      expect(seen).toHaveLength(6);
      // Every read is a GET: nothing here writes to Azure DevOps.
      for (const args of seen) {
        expect(args).not.toContain("--http-method");
        expect(args.some((arg) => arg.startsWith("https://dev.azure.com/acme"))).toBe(true);
      }
      expect(seen.find((args) => args.includes("columns"))).toContain("board=Stories");
    }),
  );

  it.effect("reads the board layout again on an explicit refresh", () =>
    Effect.gen(function* () {
      let teamReads = 0;
      const api = yield* tracker((args) => {
        const area = args[args.indexOf("--area") + 1];
        const resource = args[args.indexOf("--resource") + 1];
        if (area === "core" && resource === "teams") {
          teamReads += 1;
          return encode({ value: [] });
        }
        if (args[0] === "rest") return encode({ authenticatedUser: {} });
        return answer(args);
      });
      const scope = { cwd: "/w", host: "dev.azure.com", scope: "acme/Web App" };
      yield* api.getBoard!(scope);
      yield* api.getBoard!(scope);
      expect(teamReads).toBe(1);
      yield* api.getBoard!({ ...scope, refresh: true });
      expect(teamReads).toBe(2);
    }),
  );

  describe("parent", () => {
    const target = { cwd: "/w", host: "dev.azure.com", scope: "acme/Web App", key: "7" };
    const child = {
      ...WORK_ITEM,
      relations: [
        ...WORK_ITEM.relations,
        {
          rel: "System.LinkTypes.Hierarchy-Reverse",
          url: "https://dev.azure.com/acme/_apis/wit/workItems/3",
        },
      ],
    };
    const failure = (args: ReadonlyArray<string>) =>
      Effect.fail(
        new AzureDevOpsCli.AzureDevOpsCommandFailedError({
          operation: "execute",
          command: "az",
          cwd: "/w",
          argumentCount: args.length,
          cause: "TF401232: Work item 3 does not exist",
        }),
      );
    const withParent = (
      parent: (
        args: ReadonlyArray<string>,
      ) => Effect.Effect<string, AzureDevOpsCli.AzureDevOpsCliError>,
    ) =>
      AzureDevOpsIssueTracker.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeFileSystem.layer,
            Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
              execute: ({ args }) => {
                if (args[args.indexOf("--resource") + 1] === "workitemsbatch") {
                  return parent(args).pipe(Effect.map(TestSourceControlHost.processOutput));
                }
                return Effect.succeed(
                  TestSourceControlHost.processOutput(
                    args[0] === "boards" ? encode(child) : answer(args),
                  ),
                );
              },
            }),
          ),
        ),
      );
    const parentRow = (fields: Record<string, string>) =>
      encode({
        count: 1,
        value: [
          {
            id: 3,
            fields: {
              "System.Title": "Composer polish",
              "System.State": "Active",
              "System.TeamProject": "Web App",
              "System.WorkItemType": "User Story",
              ...fields,
            },
          },
        ],
      });

    it.effect("reads the parent a Hierarchy-Reverse relation names, with one batch read", () =>
      Effect.gen(function* () {
        const reads: string[][] = [];
        const api = yield* withParent((args) => {
          reads.push([...args]);
          return Effect.succeed(parentRow({}));
        });
        const issue = yield* api.getIssue(target);
        expect(issue.parent).toEqual({
          key: "3",
          displayKey: "#3",
          title: "Composer polish",
          url: "https://dev.azure.com/acme/Web%20App/_workitems/edit/3",
          state: { category: "open", name: "Active" },
          workItemType: "User Story",
        });
        expect(reads).toHaveLength(1);
      }),
    );

    it.effect("leaves out a parent that cannot be read, without failing the detail", () =>
      Effect.gen(function* () {
        const api = yield* withParent(failure);
        const issue = yield* api.getIssue(target);
        expect(issue.title).toBe("Composer loses focus");
        expect(issue.parent).toBeUndefined();
      }),
    );

    it.effect("leaves out a parent from another project or answered unreadably", () =>
      Effect.gen(function* () {
        const other = yield* withParent(() =>
          Effect.succeed(parentRow({ "System.TeamProject": "Other" })),
        );
        expect((yield* other.getIssue(target)).parent).toBeUndefined();
        const garbled = yield* withParent(() => Effect.succeed("not json"));
        expect((yield* garbled.getIssue(target)).parent).toBeUndefined();
        const omitted = yield* withParent(() => Effect.succeed(encode({ count: 0, value: [] })));
        expect((yield* omitted.getIssue(target)).parent).toBeUndefined();
      }),
    );
  });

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

  it.effect("reads Acceptance Criteria apart from the body, and none when blank", () =>
    Effect.gen(function* () {
      const scope = { cwd: "/w", host: "dev.azure.com", scope: "acme/Web App", key: "7" };
      const withCriteria = (criteria: string) =>
        tracker((args) =>
          args[0] === "boards"
            ? encode({
                ...WORK_ITEM,
                fields: {
                  ...WORK_ITEM.fields,
                  "Microsoft.VSTS.Common.AcceptanceCriteria": criteria,
                },
              })
            : answer(args),
        );
      const issue = yield* (yield* withCriteria("<ul><li>Focus stays</li></ul>")).getIssue(scope);
      expect(issue.acceptanceCriteria).toBe("<ul><li>Focus stays</li></ul>");
      expect(issue.body).toBe("<p>Typing drops focus.</p>");
      const blank = yield* (yield* withCriteria("  ")).getIssue(scope);
      expect(blank.acceptanceCriteria).toBeUndefined();
      expect((yield* (yield* tracker(answer)).getIssue(scope)).acceptanceCriteria).toBeUndefined();
    }),
  );

  it.effect("lists the files attached to a work item by the spelling its images use", () =>
    Effect.gen(function* () {
      const scope = { cwd: "/w", host: "dev.azure.com", scope: "acme/Web App", key: "7" };
      const file = (name: unknown, resourceSize: unknown) => ({
        rel: "AttachedFile",
        url: "https://dev.azure.com/acme/00000000-0000-4000-8000-000000000a03/_apis/wit/attachments/00000000-0000-4000-8000-000000000a02",
        attributes: { name, resourceSize },
      });
      const api = yield* tracker((args) =>
        args[0] === "boards"
          ? encode({
              ...WORK_ITEM,
              relations: [
                ...WORK_ITEM.relations,
                file("Login screen.png", 20_480),
                file("notes.txt", "big"),
                file("  ", 1),
              ],
            })
          : answer(args),
      );
      expect((yield* api.getIssue(scope)).attachments).toEqual([
        {
          name: "Login screen.png",
          url: "https://dev.azure.com/acme/00000000-0000-4000-8000-000000000a03/_apis/wit/attachments/00000000-0000-4000-8000-000000000a02?fileName=Login+screen.png",
          size: 20_480,
        },
        {
          name: "notes.txt",
          url: "https://dev.azure.com/acme/00000000-0000-4000-8000-000000000a03/_apis/wit/attachments/00000000-0000-4000-8000-000000000a02?fileName=notes.txt",
        },
      ]);
      expect((yield* (yield* tracker(answer)).getIssue(scope)).attachments).toBeUndefined();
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
          Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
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
        azureDevOps: {
          iterationPath: "Web App\\Sprint 9",
          workItemType: ["Bug", "User Story"],
          areaPath: ["Web App\\O'Hare"],
        },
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
        " AND [System.IterationPath] = 'Web App\\Sprint 9'" +
          " AND [System.WorkItemType] IN ('Bug', 'User Story')" +
          " AND [System.AreaPath] IN ('Web App\\O''Hare')",
      );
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
      // The board's open still leaves out work in a Completed-category state.
      yield* api.listIssues({ ...firstPage, azureDevOps: { openIncludesResolved: true } });
      expect(bodies.at(-1)).toContain("AND [System.State] NOT IN ('released')");
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  );

  it("counts Resolved work as open only where the board asks, and closed everywhere else", () => {
    const closed = closedStateNames([
      {
        name: "User Story",
        states: [
          { name: "New", category: "Proposed" },
          { name: "Active", category: "InProgress" },
          { name: "Resolved", category: "Resolved" },
          { name: "Closed", category: "Completed" },
        ],
      },
      { name: "Bug", states: [{ name: "Removed", category: "Removed" }] },
    ]);
    // Resolved stays a finished state, so lists, badges and filters are unchanged.
    expect([...closed]).toEqual(["resolved", "closed", "removed"]);
    expect(AzureDevOpsIssueTracker.stateClause("open", closed)).toBe(
      " AND [System.State] NOT IN ('resolved', 'closed', 'removed')",
    );
    expect(AzureDevOpsIssueTracker.stateClause("open", closed, true)).toBe(
      " AND [System.State] NOT IN ('closed', 'removed')",
    );
    // The flag changes nothing but the open state.
    expect(AzureDevOpsIssueTracker.stateClause("closed", closed, true)).toBe(
      " AND [System.State] IN ('resolved', 'closed', 'removed')",
    );
    // A project whose types report no states falls back to the stock processes.
    expect(AzureDevOpsIssueTracker.stateClause("open", closedStateNames([]), true)).toBe(
      " AND [System.State] NOT IN ('closed', 'done', 'removed', 'completed')",
    );
  });

  it.effect("names the viewer without a request that a sign-in could refuse", () =>
    Effect.gen(function* () {
      const api = yield* tracker((args) => {
        throw new Error(`unexpected az invocation ${args.join(" ")}`);
      });
      expect(yield* api.getViewer({ cwd: "/w", host: "dev.azure.com" })).toBe("@Me");
    }),
  );

  it.effect("keeps the team's current iteration across pages and reads it again on refresh", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const queries: string[] = [];
      const team = {
        id: "00000000-0000-4000-8000-000000000a01",
        name: "Web Team",
        host: "dev.azure.com",
        scope: "acme/Web App",
      };
      let current = ["Web App\\Sprint 9"];
      const api = yield* AzureDevOpsIssueTracker.make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
            execute: Effect.fnUntraced(function* ({ args }) {
              const output = (value: unknown) => TestSourceControlHost.processOutput(encode(value));
              if (args.includes("--timeframe")) {
                expect(args).toContain(team.id);
                expect(args).toContain("current");
                return output(current.map((path) => ({ path })));
              }
              const resource = args[args.indexOf("--resource") + 1];
              if (resource === "wiql") {
                const body = yield* fs
                  .readFileString(args[args.indexOf("--in-file") + 1]!)
                  .pipe(Effect.orDie);
                queries.push((JSON.parse(body) as { query: string }).query);
                return output({ workItems: [{ id: 7 }, { id: 3 }] });
              }
              if (resource === "workitemsbatch") return output({ count: 1, value: [WORK_ITEM] });
              return output(WORK_ITEM_TYPES);
            }),
          }),
        ),
      );
      const input = {
        ...team,
        cwd: "/w",
        state: "open",
        involvement: "all",
        sort: "updated",
        limit: 1,
        azureDevOps: { currentIterationTeam: team, workItemType: ["Bug"] },
      } as const;
      const first = yield* api.listIssues(input);
      expect(first.nextCursor).toBeTypeOf("string");
      current = ["Web App\\Sprint 10"];
      yield* api.listIssues({ ...input, cursor: first.nextCursor! });
      // The current sprint is slow data: kept until the window ends or a refresh asks again.
      yield* api.listIssues(input);
      yield* api.listIssues({ ...input, refresh: true });
      current = [];
      expect(yield* api.listIssues({ ...input, refresh: true })).toEqual({
        items: [],
        nextCursor: null,
      });
      expect(queries).toHaveLength(4);
      expect(queries[0]).toContain("AND [System.WorkItemType] IN ('Bug')");
      expect(queries[0]).toContain("AND [System.IterationPath] IN ('Web App\\Sprint 9')");
      expect(queries[1]).toContain("AND [System.IterationPath] IN ('Web App\\Sprint 9')");
      expect(queries[2]).toContain("AND [System.IterationPath] IN ('Web App\\Sprint 9')");
      expect(queries[3]).toContain("AND [System.IterationPath] IN ('Web App\\Sprint 10')");
    }).pipe(Effect.provide(NodeFileSystem.layer)),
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
        if (args[1] === "team") return encode([{ id: "team-1", name: "Web Team" }]);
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

  describe("listChildren", () => {
    const scope = { cwd: "/w", host: "dev.azure.com", scope: "acme/Web App" };

    interface Child {
      readonly id: number;
      readonly state?: string;
      readonly project?: string;
      readonly assignedTo?: string;
      readonly linkedTwice?: boolean;
      readonly tested?: boolean;
      readonly type?: string;
      readonly description?: string;
      readonly reproSteps?: string;
    }

    /** What Azure answers a query it refuses, as `az` reports it. */
    const refusal = (args: ReadonlyArray<string>, cause: string) =>
      Effect.fail(
        new AzureDevOpsCli.AzureDevOpsCommandFailedError({
          operation: "execute",
          command: "az",
          cwd: "/w",
          argumentCount: args.length,
          cause,
        }),
      );

    /** WIQL refuses a link query that answers more than this. */
    const WIQL_LINK_CAP = 20_000;

    /**
     * `children` maps a parent id to its children. Azure's contract for `workitemsbatch`: an id
     * in `missing` fails the whole call unless the body says `errorPolicy: "Omit"`, in which case
     * the id is left out of the answer. An id in `broken` is answered with a row that cannot be read.
     */
    function childrenTracker(
      children: Record<number, ReadonlyArray<Child>>,
      options: { missing?: ReadonlyArray<number>; broken?: ReadonlyArray<number> } = {},
    ) {
      const missing = options.missing ?? [];
      const broken = options.broken ?? [];
      const wiql: string[] = [];
      const batches: number[][] = [];
      const byId = new Map(Object.values(children).flatMap((list) => list.map((c) => [c.id, c])));
      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const api = yield* AzureDevOpsIssueTracker.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeFileSystem.layer,
              Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
                execute: ({ args }) => {
                  const resource = args[args.indexOf("--resource") + 1];
                  if (resource === "workitemtypes") {
                    return Effect.succeed(
                      TestSourceControlHost.processOutput(
                        encode({
                          value: [
                            {
                              name: "Task",
                              states: [
                                { name: "To Do", category: "Proposed" },
                                { name: "Done", category: "Completed" },
                                { name: "Removed", category: "Removed" },
                              ],
                            },
                          ],
                        }),
                      ),
                    );
                  }
                  return fs.readFileString(args[args.indexOf("--in-file") + 1]!).pipe(
                    Effect.orDie,
                    Effect.flatMap((body) => {
                      if (resource === "wiql") {
                        const query = (JSON.parse(body) as { query: string }).query;
                        wiql.push(query);
                        const asked = [...query.matchAll(/\bIN \(([\d, ]+)\)/g)].flatMap((m) =>
                          m[1]!.split(",").map(Number),
                        );
                        const relations = asked.flatMap((parent) => [
                          { rel: null, source: null, target: { id: parent } },
                          ...(children[parent] ?? [])
                            .filter((child) => Boolean(child.tested) === query.includes("TestedBy"))
                            .flatMap((child) => [
                              {
                                rel: child.tested
                                  ? "Microsoft.VSTS.Common.TestedBy-Forward"
                                  : "System.LinkTypes.Hierarchy-Forward",
                                source: { id: parent },
                                target: { id: child.id },
                              },
                              // A story can be linked to the same task twice.
                              ...(child.linkedTwice
                                ? [
                                    {
                                      rel: "System.LinkTypes.Hierarchy-Forward",
                                      source: { id: parent },
                                      target: { id: child.id },
                                    },
                                  ]
                                : []),
                            ]),
                        ]);
                        if (relations.length > WIQL_LINK_CAP) {
                          return refusal(args, "VS402337: The number of links exceeds the limit");
                        }
                        return Effect.succeed(
                          TestSourceControlHost.processOutput(
                            encode({ queryType: "oneHop", workItemRelations: relations }),
                          ),
                        );
                      }
                      const request = JSON.parse(body) as { ids: number[]; errorPolicy?: string };
                      const ids = request.ids;
                      batches.push(ids);
                      if (
                        request.errorPolicy !== "Omit" &&
                        ids.some((id) => missing.includes(id))
                      ) {
                        return refusal(args, "TF401232: Work item does not exist");
                      }
                      return Effect.succeed(
                        TestSourceControlHost.processOutput(
                          encode({
                            count: ids.length,
                            value: ids
                              .filter((id) => !missing.includes(id))
                              .map((id) => {
                                if (broken.includes(id)) return { id, fields: 5 };
                                const child = byId.get(id)!;
                                return {
                                  id,
                                  url: `https://dev.azure.com/acme/_apis/wit/workItems/${id}`,
                                  fields: {
                                    "System.Title": `Task ${id}`,
                                    "System.State": child.state ?? "To Do",
                                    "System.TeamProject": child.project ?? "Web App",
                                    "System.WorkItemType": child.type ?? "Task",
                                    ...(child.assignedTo === undefined
                                      ? {}
                                      : { "System.AssignedTo": child.assignedTo }),
                                    ...(child.description === undefined
                                      ? {}
                                      : { "System.Description": child.description }),
                                    ...(child.reproSteps === undefined
                                      ? {}
                                      : { "Microsoft.VSTS.TCM.ReproSteps": child.reproSteps }),
                                  },
                                };
                              }),
                          }),
                        ),
                      );
                    }),
                  );
                },
              }),
            ),
          ),
        );
        return { api, wiql, batches };
      }).pipe(Effect.provide(NodeFileSystem.layer));
    }

    it.effect("returns tasks grouped by parent", () =>
      Effect.gen(function* () {
        const { api, batches } = yield* childrenTracker({
          10: [
            { id: 11, assignedTo: "Theo <theo@acme.test>" },
            { id: 12, state: "Done" },
          ],
          20: [{ id: 21 }],
        });
        const result = yield* api.listChildren!({ ...scope, parentKeys: ["10", "20"] });
        expect(result).toEqual([
          {
            parentKey: "10",
            hiddenCount: 0,
            tasks: [
              {
                key: "11",
                displayKey: "#11",
                title: "Task 11",
                url: "https://dev.azure.com/acme/Web%20App/_workitems/edit/11",
                state: { category: "open", name: "To Do" },
                assignees: [{ login: "Theo <theo@acme.test>", name: null, avatarUrl: null }],
              },
              {
                key: "12",
                displayKey: "#12",
                title: "Task 12",
                url: "https://dev.azure.com/acme/Web%20App/_workitems/edit/12",
                state: { category: "closed", name: "Done" },
                assignees: [],
              },
            ],
          },
          {
            parentKey: "20",
            hiddenCount: 0,
            tasks: [expect.objectContaining({ key: "21", title: "Task 21" })],
          },
        ]);
        // One hydration for every child, not one per parent.
        expect(batches).toEqual([[11, 12, 21]]);
      }),
    );

    it.effect("carries each task's text, a Bug's Repro Steps in place of a Description", () =>
      Effect.gen(function* () {
        const { api } = yield* childrenTracker({
          10: [
            { id: 11, description: "<p>Wire the button.</p>" },
            { id: 12, type: "Bug", reproSteps: "<div>Click twice.</div>" },
            { id: 13, description: "   " },
          ],
        });
        const [children] = yield* api.listChildren!({ ...scope, parentKeys: ["10"] });
        expect(children!.tasks.map((task) => [task.key, task.description])).toEqual([
          ["11", "<p>Wire the button.</p>"],
          ["12", "<div>Click twice.</div>"],
          // A blank text is no text, so the row offers nothing to expand.
          ["13", undefined],
        ]);
        expect(children!.tasks.every((task) => task.descriptionTruncated === undefined)).toBe(true);
      }),
    );

    it.effect("cuts a long task text short, never inside a tag, and says so", () =>
      Effect.gen(function* () {
        const long = `<p>${"a".repeat(3990)}</p><img src="data:image/png;base64,${"b".repeat(50)}">`;
        const { api } = yield* childrenTracker({ 10: [{ id: 11, description: long }] });
        const [children] = yield* api.listChildren!({ ...scope, parentKeys: ["10"] });
        const [task] = children!.tasks;
        expect(task!.descriptionTruncated).toBe(true);
        expect(task!.description!.length).toBeLessThanOrEqual(4001);
        expect(task!.description).toBe(`<p>${"a".repeat(3990)}</p>…`);
      }),
    );

    it.effect("asks the batch for each task's text fields", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const bodies: string[] = [];
        const api = yield* AzureDevOpsIssueTracker.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeFileSystem.layer,
              Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
                execute: ({ args }) => {
                  const resource = args[args.indexOf("--resource") + 1];
                  if (resource === "workitemtypes") {
                    return Effect.succeed(
                      TestSourceControlHost.processOutput(encode({ value: [] })),
                    );
                  }
                  return fs.readFileString(args[args.indexOf("--in-file") + 1]!).pipe(
                    Effect.orDie,
                    Effect.map((body) => {
                      bodies.push(body);
                      return TestSourceControlHost.processOutput(
                        resource === "wiql"
                          ? encode({
                              workItemRelations: [
                                {
                                  rel: "System.LinkTypes.Hierarchy-Forward",
                                  source: { id: 10 },
                                  target: { id: 11 },
                                },
                              ],
                            })
                          : encode({ value: [] }),
                      );
                    }),
                  );
                },
              }),
            ),
          ),
        );
        yield* api.listChildren!({ ...scope, parentKeys: ["10"] });
        const batch = JSON.parse(bodies.find((body) => body.includes("fields"))!) as {
          fields: string[];
        };
        expect(batch.fields).toEqual(
          expect.arrayContaining(["System.Description", "Microsoft.VSTS.TCM.ReproSteps"]),
        );
      }).pipe(Effect.provide(NodeFileSystem.layer)),
    );

    it.effect("excludes Removed and other-project tasks and reports hiddenCount", () =>
      Effect.gen(function* () {
        const { api } = yield* childrenTracker(
          {
            10: [
              { id: 11 },
              { id: 12, state: "Removed" },
              { id: 13, project: "Other App" },
              { id: 14 },
              { id: 15 },
            ],
          },
          // Two the caller may not read, which Azure leaves out under `errorPolicy: "Omit"`.
          { missing: [14, 15] },
        );
        const [children] = yield* api.listChildren!({ ...scope, parentKeys: ["10"] });
        expect(children!.tasks.map((task) => task.key)).toEqual(["11"]);
        expect(children!.hiddenCount).toBe(2);
      }),
    );

    it.effect("chunks batch fetches at 200 ids", () =>
      Effect.gen(function* () {
        const many = Array.from({ length: 250 }, (_, index) => ({ id: 1000 + index }));
        const { api, batches } = yield* childrenTracker({ 10: many });
        const [children] = yield* api.listChildren!({ ...scope, parentKeys: ["10"] });
        expect(batches.map((ids) => ids.length)).toEqual([200, 50]);
        expect(children!.tasks).toHaveLength(250);
        expect(children!.tasks[0]!.key).toBe("1000");
        expect(children!.tasks[249]!.key).toBe("1249");
      }),
    );

    it.effect("lists a story's test cases beside its tasks, marked as tests", () =>
      Effect.gen(function* () {
        const { api } = yield* childrenTracker({ 10: [{ id: 11 }, { id: 12, tested: true }] });
        const [children] = yield* api.listChildren!({ ...scope, parentKeys: ["10"] });
        expect(children!.tasks.map((task) => [task.key, task.kind])).toEqual([
          ["11", undefined],
          ["12", "test"],
        ]);
      }),
    );

    it.effect("returns an empty tasks array for a story with no children", () =>
      Effect.gen(function* () {
        const { api, batches } = yield* childrenTracker({ 10: [] });
        const result = yield* api.listChildren!({ ...scope, parentKeys: ["10"] });
        expect(result).toEqual([{ parentKey: "10", tasks: [], hiddenCount: 0 }]);
        expect(batches).toEqual([]);
      }),
    );

    /** The parent ids a WIQL text names. */
    const queriedParents = (query: string) =>
      query.includes("Hierarchy")
        ? [...query.matchAll(/\bIN \(([\d, ]+)\)/g)].flatMap((m) => m[1]!.split(",").map(Number))
        : [];

    it.effect("queries every parent once and keeps each WIQL text under 32000 chars", () =>
      Effect.gen(function* () {
        const parents = Array.from({ length: 5000 }, (_, index) => 1_000_000_000 + index);
        const { api, wiql } = yield* childrenTracker({});
        const result = yield* api.listChildren!({ ...scope, parentKeys: parents.map(String) });
        expect(wiql.length).toBeGreaterThan(1);
        for (const query of wiql) expect(query.length).toBeLessThan(32_000);
        expect(wiql.flatMap(queriedParents).toSorted()).toEqual(parents.toSorted());
        expect(result.map((entry) => entry.parentKey)).toEqual(parents.map(String));
      }),
    );

    it.effect("merges children across parent chunks and stays under the 20000 link cap", () =>
      Effect.gen(function* () {
        // 300 stories of 150 tasks is 45000 links: no one query may ask for them all.
        const parents = Array.from({ length: 300 }, (_, index) => 100 + index);
        const children = Object.fromEntries(
          parents.map((parent, index) => [
            parent,
            Array.from({ length: 150 }, (_, task) => ({ id: 10_000 + index * 150 + task })),
          ]),
        );
        const { api, wiql } = yield* childrenTracker(children);
        const result = yield* api.listChildren!({ ...scope, parentKeys: parents.map(String) });
        expect(wiql.length).toBeGreaterThan(1);
        expect(wiql.flatMap(queriedParents).toSorted()).toEqual(parents.toSorted());
        expect(result).toHaveLength(300);
        for (const [index, entry] of result.entries()) {
          expect(entry.hiddenCount).toBe(0);
          expect(entry.tasks.map((task) => task.key)).toEqual(
            children[parents[index]!]!.map((child) => String(child.id)),
          );
        }
      }),
    );

    it.effect("lists a task linked twice under the same parent once", () =>
      Effect.gen(function* () {
        const { api } = yield* childrenTracker({ 10: [{ id: 11, linkedTwice: true }, { id: 12 }] });
        const [children] = yield* api.listChildren!({ ...scope, parentKeys: ["10"] });
        expect(children!.tasks.map((task) => task.key)).toEqual(["11", "12"]);
        expect(children!.hiddenCount).toBe(0);
      }),
    );

    it.effect("counts a child Azure answers with an unreadable row as hidden", () =>
      Effect.gen(function* () {
        const { api } = yield* childrenTracker({ 10: [{ id: 11 }, { id: 12 }] }, { broken: [12] });
        const [children] = yield* api.listChildren!({ ...scope, parentKeys: ["10"] });
        expect(children!.tasks.map((task) => task.key)).toEqual(["11"]);
        expect(children!.hiddenCount).toBe(1);
      }),
    );
  });
});

describe("searchClause", () => {
  it("matches a work item ID exactly, written plain, with # or with a board prefix", () => {
    for (const text of ["12345", "#12345", "AB#12345", " ab#12345 "]) {
      expect(AzureDevOpsIssueTracker.searchClause(text)).toBe(
        ` AND ([System.Id] = 12345 OR [System.Title] CONTAINS '${text.trim()}')`,
      );
    }
  });

  it("matches other text against titles only, quoted", () => {
    expect(AzureDevOpsIssueTracker.searchClause("login bug")).toBe(
      " AND [System.Title] CONTAINS 'login bug'",
    );
    expect(AzureDevOpsIssueTracker.searchClause("O'Hare #12")).toBe(
      " AND [System.Title] CONTAINS 'O''Hare #12'",
    );
    // Beyond an int32 it cannot be an ID, and WIQL would refuse the comparison.
    expect(AzureDevOpsIssueTracker.searchClause("99999999999")).toBe(
      " AND [System.Title] CONTAINS '99999999999'",
    );
    expect(AzureDevOpsIssueTracker.searchClause("   ")).toBe("");
  });
});

describe("involvementClause", () => {
  it("matches the account by @Me or by its unique name", () => {
    expect(AzureDevOpsIssueTracker.involvementClause("assigned", "raj.kumar@x.ai")).toBe(
      " AND ([System.AssignedTo] = @Me OR [System.AssignedTo] CONTAINS 'raj.kumar@x.ai')",
    );
    expect(AzureDevOpsIssueTracker.involvementClause("authored", "o'neil@x.ai")).toBe(
      " AND ([System.CreatedBy] = @Me OR [System.CreatedBy] CONTAINS 'o''neil@x.ai')",
    );
  });

  it("falls back to @Me alone without a resolved name", () => {
    expect(AzureDevOpsIssueTracker.involvementClause("assigned", null)).toBe(
      " AND [System.AssignedTo] = @Me",
    );
    expect(AzureDevOpsIssueTracker.involvementClause("authored", null)).toBe(
      " AND [System.CreatedBy] = @Me",
    );
  });

  it("adds nothing for all or mentioned", () => {
    expect(AzureDevOpsIssueTracker.involvementClause("all", "a@b.c")).toBe("");
    expect(AzureDevOpsIssueTracker.involvementClause("mentioned", "a@b.c")).toBe("");
  });
});

describe("assigned listing", () => {
  const run = (viewerReply: () => string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const queries: string[] = [];
      let lookups = 0;
      const api = yield* AzureDevOpsIssueTracker.make.pipe(
        Effect.provide(
          Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
            execute: Effect.fnUntraced(function* ({ args }) {
              const output = (value: unknown) => TestSourceControlHost.processOutput(encode(value));
              if (args[0] === "rest") {
                lookups += 1;
                expect(args).toContain(
                  "https://dev.azure.com/acme/_apis/connectionData?api-version=7.1-preview",
                );
                return TestSourceControlHost.processOutput(viewerReply());
              }
              const resource = args[args.indexOf("--resource") + 1];
              if (resource === "wiql") {
                const body = yield* fs
                  .readFileString(args[args.indexOf("--in-file") + 1]!)
                  .pipe(Effect.orDie);
                queries.push((JSON.parse(body) as { query: string }).query);
                return output({ workItems: [] });
              }
              return output(WORK_ITEM_TYPES);
            }),
          }),
        ),
      );
      const input = {
        cwd: "/w",
        host: "dev.azure.com",
        scope: "acme/Web App",
        state: "open",
        involvement: "assigned",
        viewer: "@Me",
        sort: "updated",
        limit: 5,
      } as const;
      yield* api.listIssues(input);
      yield* api.listIssues(input);
      yield* api.listIssues({
        cwd: "/w",
        host: input.host,
        scope: input.scope,
        state: "open",
        involvement: "all",
        sort: "updated",
        limit: 5,
      });
      return { queries, lookups };
    }).pipe(Effect.provide(NodeFileSystem.layer));

  it.effect("also matches the resolved unique name, reading the account once", () =>
    Effect.gen(function* () {
      const { queries, lookups } = yield* run(() =>
        encode({
          authenticatedUser: { properties: { Account: { $value: "raj.kumar@x.ai" } } },
        }),
      );
      expect(lookups).toBe(1);
      expect(queries[0]).toContain(
        "AND ([System.AssignedTo] = @Me OR [System.AssignedTo] CONTAINS 'raj.kumar@x.ai')",
      );
      expect(queries[2]).not.toContain("AssignedTo");
    }),
  );

  it.effect("falls back to @Me when the account cannot be read", () =>
    Effect.gen(function* () {
      const { queries } = yield* run(() => "not json");
      expect(queries[0]).toContain("AND [System.AssignedTo] = @Me");
      expect(queries[0]).not.toContain("CONTAINS");
    }),
  );
});

describe("listCandidates iteration teams", () => {
  it.effect("keeps teams and sprints between reads until an explicit refresh", () =>
    Effect.gen(function* () {
      let reads = 0;
      const api = yield* tracker((args) => {
        reads += 1;
        const resource = args[args.indexOf("--resource") + 1];
        if (args[0] === "boards" && args[1] === "iteration" && args[2] === "team") {
          return encode([{ name: "Sprint 6", path: "Web App\\Sprint 6" }]);
        }
        if (args[0] === "boards") return encode({ name: "Web App" });
        if (args[0] === "devops" && args[1] === "team" && args[2] === "list") {
          return encode([{ id: "00000000-0000-4000-8000-000000000a01", name: "Web Team" }]);
        }
        if (args[0] === "devops" && args[1] === "team") return encode([]);
        if (resource === "workitemtypes") return encode(WORK_ITEM_TYPES);
        if (resource === "tags") return encode({ value: [] });
        throw new Error(`unexpected az invocation ${args.join(" ")}`);
      });
      const scope = { cwd: "/w", host: "dev.azure.com", scope: "acme/Web App" };
      yield* api.listCandidates!(scope);
      const first = reads;
      expect(first).toBeGreaterThan(0);
      yield* api.listCandidates!(scope);
      expect(reads).toBe(first);
      yield* api.listCandidates!({ ...scope, refresh: true });
      expect(reads).toBe(first * 2);
    }),
  );

  it.effect("carries each team's current iteration and its finish date", () =>
    Effect.gen(function* () {
      const api = yield* tracker((args) => {
        const resource = args[args.indexOf("--resource") + 1];
        if (args[0] === "boards" && args[1] === "iteration" && args[2] === "team") {
          return encode([
            {
              name: "Sprint 6",
              path: "Web App\\Sprint 6",
              attributes: { finishDate: "2026-10-30T00:00:00Z" },
            },
          ]);
        }
        if (args[0] === "boards") return encode({ name: "Web App" });
        if (args[0] === "devops" && args[1] === "team" && args[2] === "list") {
          return encode([{ id: "00000000-0000-4000-8000-000000000a01", name: "Web Team" }]);
        }
        if (args[0] === "devops" && args[1] === "team") return encode([]);
        if (resource === "workitemtypes") return encode(WORK_ITEM_TYPES);
        if (resource === "tags") return encode({ value: [] });
        throw new Error(`unexpected az invocation ${args.join(" ")}`);
      });
      const result = yield* api.listCandidates!({
        cwd: "/w",
        host: "dev.azure.com",
        scope: "acme/Web App",
      });
      expect(result.azureDevOps?.iterationTeams).toEqual([
        {
          id: "00000000-0000-4000-8000-000000000a01",
          name: "Web Team",
          host: "dev.azure.com",
          scope: "acme/Web App",
          currentIteration: { name: "Sprint 6", finishDate: "2026-10-30T00:00:00Z" },
        },
      ]);
    }),
  );

  it.effect("reads each team's whole sprint schedule without a timeframe", () =>
    Effect.gen(function* () {
      const scheduleReads: string[][] = [];
      const api = yield* tracker((args) => {
        const resource = args[args.indexOf("--resource") + 1];
        if (args[0] === "boards" && args[1] === "iteration" && args[2] === "team") {
          if (args.includes("--timeframe")) return encode([{ path: "Web App\\Sprint 6" }]);
          scheduleReads.push([...args]);
          return encode([
            {
              name: "Sprint 5",
              path: "Web App\\Sprint 5",
              attributes: { startDate: "2026-10-03T00:00:00Z", finishDate: "2026-10-16T00:00:00Z" },
            },
            { path: "Web App\\Sprint 6", attributes: { startDate: null, finishDate: null } },
          ]);
        }
        if (args[0] === "boards") return encode({ name: "Web App" });
        if (args[0] === "devops" && args[1] === "team" && args[2] === "list") {
          return encode([{ id: "00000000-0000-4000-8000-000000000a01", name: "Web Team" }]);
        }
        if (args[0] === "devops" && args[1] === "team") return encode([]);
        if (resource === "workitemtypes") return encode(WORK_ITEM_TYPES);
        if (resource === "tags") return encode({ value: [] });
        throw new Error(`unexpected az invocation ${args.join(" ")}`);
      });
      const result = yield* api.listCandidates!({
        cwd: "/w",
        host: "dev.azure.com",
        scope: "acme/Web App",
      });
      expect(scheduleReads).toHaveLength(1);
      expect(scheduleReads[0]).not.toContain("--method");
      expect(result.azureDevOps?.teamIterations).toEqual({
        "00000000-0000-4000-8000-000000000a01": [
          {
            name: "Sprint 5",
            path: "Web App\\Sprint 5",
            startDate: "2026-10-03T00:00:00Z",
            finishDate: "2026-10-16T00:00:00Z",
          },
          { name: "Sprint 6", path: "Web App\\Sprint 6" },
        ],
      });
    }),
  );
});
