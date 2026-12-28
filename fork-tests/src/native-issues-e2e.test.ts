/**
 * The native tracker end to end: the registered driver, the machine's sync and the agents' MCP tools
 * against the production cloud on a migrated Postgres.
 */
import { CABRICODE_KIND } from "@cabricode/issue-tracker-cabricode/shared/issueUrl";
import { type Cloud, type CloudUser, startCloud } from "@cabricode/cloud/testkit/cloudServer";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";

import { IssuesToolkit } from "../../apps/server/src/mcp/toolkits/issues/tools.ts";
import {
  acmeProject,
  CLOUD_ADDRESS,
  startIssueMachine,
} from "../../apps/server/testkit/CabriCodeIssueMachine.ts";

const WEB = acmeProject(ProjectId.make("project-web"), "web");
const host = "cabricode";

/** A cloud of its own per test, with Ada, her colleague Bob, and a scope named WEB. */
const startOrg = Effect.gen(function* () {
  const cloud = yield* Effect.acquireRelease(
    Effect.promise(() => startCloud({ allowPublicSignup: true, publicOrigin: CLOUD_ADDRESS })),
    (started) => Effect.promise(() => started.stop()),
  );
  return yield* Effect.promise(async () => {
    const ada = await cloud.signUp("Ada");
    const bob = await cloud.signUp("Bob");
    const outsider = await cloud.signUp("Oscar");
    await cloud.join(ada, bob, "member");
    const scope = { key: "WEB", name: "Web" };
    await ada.api("POST", `/v1/orgs/${ada.orgId}/issue-scopes`, scope);
    return { cloud, ada, bob, outsider };
  });
});

const startMachine = (cloud: Cloud, user: CloudUser, thread: string) =>
  startIssueMachine({ cloud, user, projects: [WEB], threadId: ThreadId.make(thread) });

const target = { cwd: WEB.workspaceRoot, host, scope: "WEB" };
const draft = { ...target, body: "", labels: [], assignees: [] };
const listing = { ...target, state: "all", involvement: "all", sort: "created" } as const;

describe("the registered driver", () => {
  it.live("numbers 50 concurrent creates WEB-1 to WEB-50, whatever fails among them", () =>
    Effect.gen(function* () {
      const { cloud, ada, outsider } = yield* startOrg;
      const { tracker } = yield* startMachine(cloud, ada, "thread-a");
      const creates = Array.from({ length: 50 }, (_, index) =>
        tracker.create({ ...draft, title: `Issue ${index}`, labels: [`l${index % 3}`, "all"] }),
      );
      const failing = tracker.create({ ...draft, title: "Bad", assignees: [outsider.email] });
      // The refused ones run among the others, and must not use a number up.
      const outcomes = yield* Effect.forEach(
        creates.flatMap((create, index) => (index % 10 === 0 ? [failing, create] : [create])),
        Effect.option,
        { concurrency: "unbounded" },
      );
      const keys = outcomes.flatMap((outcome) =>
        outcome._tag === "Some" ? [outcome.value.key] : [],
      );
      expect(outcomes).toHaveLength(55);
      expect(keys.toSorted()).toEqual(
        Array.from({ length: 50 }, (_, index) => `WEB-${index + 1}`).toSorted(),
      );
    }),
  );

  it.live("pages issues and comments of the same millisecond, each exactly once", () =>
    Effect.gen(function* () {
      const { cloud, ada } = yield* startOrg;
      const { tracker } = yield* startMachine(cloud, ada, "thread-a");
      const count = (length: number) => Array.from({ length }, (_, index) => index + 1);
      yield* Effect.forEach(count(11), (index) =>
        tracker.create({ ...draft, title: `Issue ${index}` }),
      );
      const issue = { ...target, key: "WEB-1" };
      yield* Effect.forEach(
        count(120),
        (index) => tracker.comment({ ...issue, body: `c${index}` }),
        { concurrency: 10 },
      );
      // Different microseconds, which a cursor in milliseconds could not tell apart.
      const at = `timestamptz '2026-01-02T03:04:05.678Z' + random() * interval '400 microseconds'`;
      yield* Effect.promise(async () => {
        await cloud.db.execute(
          `update cabricode_issues set created_at = ${at}, updated_at = ${at}`,
        );
        await cloud.db.execute(`update cabricode_issue_comments set created_at = ${at}`);
      });

      const pagesOf = Effect.fnUntraced(function* (sort: "created" | "updated") {
        const seen: Array<ReadonlyArray<string>> = [];
        let cursor: string | undefined;
        do {
          const page = yield* tracker.listIssues({
            ...listing,
            sort,
            limit: 4,
            ...(cursor && { cursor }),
          });
          seen.push(page.items.map(({ key }) => key));
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined);
        return seen;
      });
      const newestFirst = count(11).toReversed();
      const pages = [newestFirst.slice(0, 4), newestFirst.slice(4, 8), newestFirst.slice(8)];
      const expected = pages.map((page) => page.map((number) => `WEB-${number}`));
      expect(yield* pagesOf("created")).toEqual(expected);
      expect(yield* pagesOf("updated")).toEqual(expected);

      const detail = yield* tracker.getIssue(issue);
      expect(detail).toMatchObject({ commentCount: 120 });
      const comments = [...detail.comments];
      for (let cursor = detail.commentsCursor; cursor;) {
        const page = yield* tracker.getComments({ ...issue, cursor });
        // Each page reads oldest first, and goes in front of the ones after it.
        comments.unshift(...page.comments);
        cursor = page.nextCursor;
      }
      expect(comments.map(({ body }) => body).toSorted()).toEqual(
        count(120)
          .map((index) => `c${index}`)
          .toSorted(),
      );
      // Ties fall back to the id, so the pages join into one order.
      expect(comments.map(({ id }) => id)).toEqual(comments.map(({ id }) => id).toSorted());
    }),
  );

  it.live("offers the templates that the org's admin wrote, and files an issue from one", () =>
    Effect.gen(function* () {
      const { cloud, ada, bob } = yield* startOrg;
      const { tracker } = yield* startMachine(cloud, bob, "thread-a");
      expect(yield* tracker.listTemplates(target)).toEqual({
        templates: [],
        blankIssuesEnabled: true,
      });
      const key = yield* Effect.promise(async () => {
        const path = `/v1/admin/orgs/${ada.orgId}/issue-scopes/WEB`;
        const label = await ada.api("POST", `${path}/labels`, { name: "Bug", color: null });
        const input = {
          name: "Bug report",
          description: "Something is broken",
          titlePrefix: "Bug: ",
          body: "Steps to reproduce",
          labelIds: [label.json.id],
        };
        expect((await bob.api("POST", `${path}/templates`, input)).status).toBe(404);
        const template = await ada.api("POST", `${path}/templates`, input);
        expect(template.status, template.text).toBe(200);
        return template.json.id as string;
      });
      const { templates } = yield* tracker.listTemplates(target);
      expect(templates).toEqual([
        {
          key,
          name: "Bug report",
          about: "Something is broken",
          title: "Bug: ",
          body: "Steps to reproduce",
          labels: ["Bug"],
          assignees: [],
        },
      ]);
      const [{ title, body, labels }] = templates as [(typeof templates)[number]];
      yield* tracker.create({ ...draft, title: `${title}no sound`, body, labels });
      expect(yield* tracker.getIssue({ ...target, key: "WEB-1" })).toMatchObject({
        title: "Bug: no sound",
        body: "Steps to reproduce",
        labels: [{ name: "Bug" }],
      });
    }),
  );

  it.live("finds, edits, moves, discusses and reacts to issues", () =>
    Effect.gen(function* () {
      const { cloud, ada, bob, outsider } = yield* startOrg;
      const { tracker } = yield* startMachine(cloud, ada, "thread-a");
      yield* Effect.forEach(
        [
          { title: "100% broken", labels: ["Bug", "ui"] },
          { title: "snake_case", labels: ["bug"], assignees: [bob.email] },
          { title: "snakeXcase", body: "C:\\temp" },
        ],
        (issue) => tracker.create({ ...draft, ...issue }),
      );
      const find = (input: object) =>
        tracker
          .listIssues({ ...listing, limit: 50, ...input })
          .pipe(Effect.map(({ items }) => items.map(({ key }) => key)));
      const searches: Array<readonly [object, ReadonlyArray<string>]> = [
        // Wildcards of the database are plain characters to a person.
        [{ query: "%" }, ["WEB-1"]],
        [{ query: "e_c" }, ["WEB-2"]],
        [{ query: "\\" }, ["WEB-3"]],
        [{ query: "SNAKE" }, ["WEB-3", "WEB-2"]],
        [{ query: "2" }, ["WEB-2"]],
        [{ query: "#2" }, ["WEB-2"]],
        [{ query: "web-2" }, ["WEB-2"]],
        [{ query: "API-2" }, []],
        [{ labels: ["BUG"] }, ["WEB-2", "WEB-1"]],
        [{ labels: ["bug", "ui"] }, ["WEB-1"]],
        [{ assignee: bob.email }, ["WEB-2"]],
      ];
      for (const [input, keys] of searches) {
        expect(yield* find(input), JSON.stringify(input)).toEqual(keys);
      }
      // Naming a label created it once, under its first spelling.
      expect(yield* tracker.listCandidates({ ...target, query: "" })).toMatchObject({
        labels: [{ name: "Bug" }, { name: "ui" }],
        assignees: [{ login: ada.email }, { login: bob.email }],
      });

      const issue = { ...target, key: "WEB-1" };
      const refused = yield* Effect.flip(
        tracker.update({ ...issue, title: "Half", assignees: [outsider.email] }),
      );
      expect(refused.detail).toContain(outsider.email);
      yield* tracker.update({ ...issue, assignees: [bob.email], labels: ["ui", "p1"] });
      expect(yield* tracker.getIssue(issue)).toMatchObject({
        title: "100% broken",
        assignees: [{ login: bob.email }],
      });

      const states: Array<unknown> = [];
      for (const state of ["In Progress", "Done", "Canceled", "Todo"]) {
        yield* tracker.setState({ ...issue, state });
        states.push((yield* tracker.getIssue(issue)).state);
      }
      expect(states).toEqual([
        { category: "open", name: "In Progress" },
        { category: "closed", name: "Done", closeReason: "completed" },
        { category: "closed", name: "Canceled", closeReason: "canceled" },
        { category: "open", name: "Todo" },
      ]);
      expect(yield* Effect.flip(tracker.setState({ ...issue, state: "Nope" }))).toMatchObject({
        reason: "failed",
      });

      yield* tracker.comment({ ...issue, body: "Looking" });
      const subjectId = (yield* tracker.getIssue(issue)).comments[0]!.id;
      const heart = { ...issue, content: "heart" } as const;
      // Twice is once.
      yield* tracker.setReaction({ ...heart, reacted: true });
      yield* tracker.setReaction({ ...heart, reacted: true });
      yield* tracker.setReaction({ ...heart, subjectId, reacted: true });
      const loved = { content: "heart", count: 1, viewerHasReacted: true };
      expect(yield* tracker.getIssue(issue)).toMatchObject({
        reactions: [loved],
        comments: [{ body: "Looking", author: { login: ada.email }, reactions: [loved] }],
      });
      yield* tracker.setReaction({ ...heart, reacted: false });
      expect(yield* tracker.getIssue(issue)).toMatchObject({
        reactions: [],
        comments: [{ reactions: [loved] }],
      });
    }),
  );
});

describe("two machines of one person", () => {
  it.live("share repositories and linked threads, and keep working without the cloud", () =>
    Effect.gen(function* () {
      const { cloud, ada } = yield* startOrg;
      const a = yield* startMachine(cloud, ada, "thread-a");
      // A machine's first sync has settled its repositories by the time it reports its threads.
      expect(yield* Queue.take(a.writes)).toBe("thread-links");
      expect((yield* a.connections.list).bindings).toEqual({});
      const binding = { tracker: CABRICODE_KIND, scope: "WEB" };
      yield* a.connections.bindProject({ projectId: WEB.id, binding });
      expect(yield* Queue.take(a.writes)).toBe("repo-bindings");

      const b = yield* startMachine(cloud, ada, "thread-b");
      expect(yield* Queue.take(b.writes)).toBe("thread-links");
      expect((yield* b.connections.list).bindings).toEqual({ [WEB.id]: binding });

      const { url } = yield* a.call("create_issue", { title: "Shared" });
      const key = { tracker: CABRICODE_KIND, host, scope: "WEB", key: "WEB-1" };
      yield* a.call("link_issue", { key: "WEB-1" });
      expect(yield* Queue.take(a.writes)).toBe("thread-links");
      const threadOfA = { environmentId: a.environmentId, threadId: "thread-a" };
      expect(yield* b.sync.remoteThreads(key)).toMatchObject([threadOfA]);
      expect((yield* b.threadIssues.linkedThreads(key)).threads).toEqual([]);
      // A machine is not told about its own thread.
      expect(yield* a.sync.remoteThreads(key)).toEqual([]);

      // Unbinding is a choice about this machine: a restart, and the sync it starts with, keep it.
      yield* b.connections.bindProject({ projectId: WEB.id, binding: null });
      yield* b.stop;
      const restarted = yield* b.start();
      expect(yield* Queue.take(b.writes)).toBe("thread-links");
      expect((yield* restarted.connections.list).bindings).toEqual({});
      expect((yield* a.connections.list).bindings).toEqual({ [WEB.id]: binding });

      yield* restarted.call("link_issue", { url });
      expect(yield* Queue.take(b.writes)).toBe("thread-links");
      const threadOfB = { environmentId: b.environmentId, threadId: "thread-b" };
      expect(yield* a.sync.remoteThreads(key)).toMatchObject([threadOfB]);
      yield* a.call("unlink_issue", { key: "WEB-1" });
      expect(yield* Queue.take(a.writes)).toBe("thread-links");
      expect(yield* restarted.sync.remoteThreads(key)).toEqual([]);

      yield* Effect.promise(() => cloud.stop());
      expect(yield* a.sync.remoteThreads(key)).toEqual([]);
      expect((yield* restarted.threadIssues.linkedThreads(key)).threads).toMatchObject([
        { id: "thread-b", projectId: WEB.id },
      ]);
      expect(yield* restarted.call("list_thread_issues", {})).toMatchObject({
        issues: [{ key: "WEB-1" }],
      });
    }),
  );
});

describe("the agents' issue tools", () => {
  it.live("all work against the cloud", () =>
    Effect.gen(function* () {
      const { cloud, ada, bob } = yield* startOrg;
      const { call, connections } = yield* startMachine(cloud, ada, "thread-a");
      yield* connections.bindProject({
        projectId: WEB.id,
        binding: { tracker: CABRICODE_KIND, scope: "WEB" },
      });
      const called = new Set<string>();
      const use: typeof call = (name, params) => {
        called.add(name);
        return call(name, params);
      };

      const created = yield* use("create_issue", {
        title: "Login fails",
        body: "Steps",
        labels: ["bug"],
        assignees: [bob.email],
      });
      expect(created).toMatchObject({
        tracker: CABRICODE_KIND,
        scope: "WEB",
        key: "WEB-1",
        url: `${CLOUD_ADDRESS}/cabricode/issue/WEB-1`,
      });
      yield* use("create_issue", { title: "Another" });
      yield* use("comment_on_issue", { key: "web-1", body: "On it" });
      const read = yield* use("read_issue", { url: created.url });
      expect(read).toMatchObject({
        title: "Login fails",
        body: "Steps",
        assignees: [bob.email],
        writable: true,
        comments: [{ author: ada.email, body: "On it" }],
      });
      expect(yield* use("list_issues", { query: "login" })).toMatchObject({
        issues: [{ key: "WEB-1", labels: ["bug"] }],
        errors: [],
      });
      yield* use("set_issue_state", { key: "WEB-1", state: "Done" });
      expect(yield* use("list_issues", { state: "open" })).toMatchObject({
        issues: [{ key: "WEB-2" }],
      });

      expect(yield* use("link_issue", { key: "WEB-1" })).toMatchObject({ alreadyLinked: false });
      expect(yield* use("link_issue", { url: created.url })).toMatchObject({ alreadyLinked: true });
      expect(yield* use("list_thread_issues", {})).toMatchObject({ issues: [{ key: "WEB-1" }] });
      yield* use("unlink_issue", { key: "WEB-1" });
      expect(yield* use("list_thread_issues", {})).toMatchObject({ issues: [] });

      // What the tools wrote is what everyone else reads.
      const seen = yield* Effect.promise(() => bob.api("GET", "/v1/issue-scopes/WEB/issues/WEB-1"));
      expect(seen.json).toMatchObject({ state: { name: "Done" }, commentCount: 1 });
      // An upstream sync that adds a tool must extend this test.
      expect([...called].toSorted()).toEqual(Object.keys(IssuesToolkit.tools).toSorted());
    }),
  );
});
