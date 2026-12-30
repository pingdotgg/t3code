import { inArray, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import * as CloudDb from "../db.ts";
import { auditLogs, issues } from "../persistence/schema.ts";
import { type Cloud, type CloudUser, makeMachine, startCloud } from "../testkit/cloudServer.ts";
import * as IssueAccess from "./IssueAccess.ts";
import * as IssueStream from "./IssueStream.ts";

let cloud: Cloud;
let ada: CloudUser;
let bob: CloudUser;
let viewer: CloudUser;
let outsider: CloudUser;
beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true });
  [ada, bob, viewer, outsider] = (await Promise.all(
    ["Ada", "Bob", "Vera", "Oscar"].map((name) => cloud.signUp(name)),
  )) as [CloudUser, CloudUser, CloudUser, CloudUser];
  await cloud.join(ada, bob, "member");
  await cloud.join(ada, viewer, "viewer");
});
afterAll(() => cloud.stop());

const newScope = async (key: string) => {
  const created = await ada.api("POST", `/v1/orgs/${ada.orgId}/issue-scopes`, { key, name: key });
  expect(created.status).toBe(200);
  return `/v1/issue-scopes/${key}`;
};
const create = async (scope: string, title: string, input: object = {}, by = ada) => {
  const reply = await by.api("POST", `${scope}/issues`, {
    title,
    body: "",
    labels: [],
    assignees: [],
    ...input,
  });
  expect(reply.status, reply.text).toBe(200);
  return reply.json.key as string;
};
const list = (scope: string, query: object = {}, by = ada) => {
  const search = new URLSearchParams({
    state: "all",
    involvement: "all",
    sort: "created",
    limit: "50",
  });
  for (const [name, value] of Object.entries(query)) {
    search.delete(name);
    for (const item of [value].flat()) search.append(name, String(item));
  }
  return by.api("GET", `${scope}/issues?${search}`);
};
const keys = async (...input: Parameters<typeof list>) =>
  ((await list(...input)).json.items as Array<{ key: string }>).map(({ key }) => key);

describe("access", () => {
  it("hides an org from outsiders and follows the role of each member", async () => {
    const scope = await newScope("ACC");
    const key = await create(scope, "Secret");
    const issue = `${scope}/issues/${key}`;
    expect((await outsider.api("GET", issue)).status).toBe(404);
    expect((await list(scope, {}, outsider)).status).toBe(404);
    expect((await outsider.api("POST", `${issue}/comments`, { body: "hi" })).status).toBe(404);
    expect((await outsider.api("GET", `/v1/orgs/${ada.orgId}/issues/stream`)).status).toBe(404);
    // The same answer as for a scope nobody has.
    expect((await outsider.api("GET", issue)).json._tag).toBe(
      (await outsider.api("GET", "/v1/issue-scopes/NOPE/issues/NOPE-1")).json._tag,
    );

    expect((await viewer.api("GET", issue)).json.viewerPermissions.comment).toBe(false);
    const writes = [
      viewer.api("PATCH", issue, { title: "Mine" }),
      viewer.api("POST", `${issue}/state`, { state: "Done" }),
      viewer.api("POST", `${issue}/comments`, { body: "hi" }),
      viewer.api("POST", `${scope}/issues`, { title: "x", body: "", labels: [], assignees: [] }),
      bob.api("POST", `/v1/orgs/${ada.orgId}/issue-scopes`, { key: "BOB", name: "Bob" }),
      bob.api("PUT", `/v1/orgs/${ada.orgId}/repo-bindings`, {
        canonicalRepoKey: "github.com/a/b",
        scopeKey: "ACC",
      }),
    ];
    expect((await Promise.all(writes)).map(({ status }) => status)).toEqual(writes.map(() => 403));
    expect((await bob.api("PATCH", issue, { title: "Ours" })).status).toBe(204);
    expect((await cloud.client()("GET", issue)).status).toBe(401);
  });

  it("keeps scope keys unique across the instance and binds repositories", async () => {
    await newScope("REPO");
    const taken = await outsider.api("POST", `/v1/orgs/${outsider.orgId}/issue-scopes`, {
      key: "REPO",
      name: "Mine",
    });
    expect(taken.status).toBe(409);
    const bindings = `/v1/orgs/${ada.orgId}/repo-bindings`;
    const binding = { canonicalRepoKey: "github.com/acme/web", scopeKey: "REPO" };
    expect((await ada.api("PUT", bindings, binding)).status).toBe(204);
    expect((await bob.api("GET", bindings)).json).toEqual({ bindings: [binding] });
    const foreign = await outsider.api("PUT", `/v1/orgs/${outsider.orgId}/repo-bindings`, binding);
    expect(foreign.status).toBe(400);
    const query = new URLSearchParams({ canonicalRepoKey: binding.canonicalRepoKey });
    expect((await ada.api("DELETE", `${bindings}?${query}`)).status).toBe(204);
    expect((await ada.api("GET", bindings)).json).toEqual({ bindings: [] });

    // Removing nothing is not worth an entry.
    expect((await ada.api("DELETE", `${bindings}?${query}`)).status).toBe(204);
    const audited = await cloud.db
      .select({ action: auditLogs.action, ipAddress: auditLogs.ipAddress })
      .from(auditLogs)
      .where(inArray(auditLogs.targetId, ["REPO", binding.canonicalRepoKey]))
      .orderBy(auditLogs.createdAt);
    expect(audited).toEqual(
      ["issue_scope.created", "repo_binding.set", "repo_binding.removed"].map((action) => ({
        action,
        ipAddress: expect.any(String),
      })),
    );
  });
});

describe("an issue", () => {
  it("is created, edited, discussed, closed and reopened", async () => {
    const scope = await newScope("CRUD");
    const key = await create(scope, "Crash", {
      body: "It fails",
      labels: ["Bug", "bug", "ui"],
      assignees: [bob.email],
    });
    expect(key).toBe("CRUD-1");
    const path = `${scope}/issues/${key}`;
    const read = async (by = ada) => (await by.api("GET", path)).json;
    expect(await read()).toMatchObject({
      key,
      url: "http://cloud.test/cabricode/issue/CRUD-1",
      body: "It fails",
      author: { login: ada.email, name: "Ada" },
      state: { category: "open", name: "Backlog" },
      labels: [{ name: "Bug" }, { name: "ui" }],
      assignees: [{ login: bob.email }],
      closedAt: null,
    });
    const redirect = await cloud.client()("GET", "/cabricode/issue/CRUD-1");
    expect(redirect.headers.location).toBe("http://app.test/issues?q=CRUD-1&status=all");

    const patch = (body: object) => ada.api("PATCH", path, body);
    expect((await patch({ labels: ["ui", "p1"], assignees: [], title: "Crash!" })).status).toBe(
      204,
    );
    expect((await patch({ assignees: [outsider.email] })).status).toBe(400);
    expect((await patch({})).status).toBe(400);
    expect((await patch({ externalLinks: ["https://example.com/1"] })).status).toBe(204);

    const setState = (state: string) => bob.api("POST", `${path}/state`, { state });
    for (const state of ["In Progress", "Done", "Done"]) {
      expect((await setState(state)).status).toBe(204);
    }
    expect((await read()).state).toEqual({
      category: "closed",
      name: "Done",
      closeReason: "completed",
    });
    expect((await read()).closedAt).toEqual(expect.any(String));
    expect((await setState("Canceled")).status).toBe(204);
    expect((await read()).state.closeReason).toBe("canceled");
    expect((await setState("Todo")).status).toBe(204);
    expect((await setState("Nonsense")).status).toBe(400);

    expect((await bob.api("POST", `${path}/comments`, { body: "Looking" })).status).toBe(204);
    const [comment] = (await read()).comments;
    expect(comment).toMatchObject({ body: "Looking", author: { login: bob.email } });
    const react = (by: CloudUser, subjectId: string | null, reacted: boolean) =>
      by.api("POST", `${path}/reactions`, {
        ...(subjectId && { subjectId }),
        content: "heart",
        reacted,
      });
    for (const by of [ada, bob, bob]) expect((await react(by, comment.id, true)).status).toBe(204);
    expect((await react(ada, null, true)).status).toBe(204);
    expect((await react(ada, null, false)).status).toBe(204);
    expect((await react(ada, "00000000-0000-4000-8000-000000000000", true)).status).toBe(404);

    const final = await read();
    expect(final).toMatchObject({
      title: "Crash!",
      closedAt: null,
      state: { category: "open", name: "Todo" },
      externalLinks: ["https://example.com/1"],
      reactions: [],
      commentCount: 1,
    });
    expect(final.state.closeReason).toBeUndefined();
    expect(final.comments[0].reactions).toEqual([
      { content: "heart", count: 2, actors: [bob.email], viewerHasReacted: true },
    ]);
    expect(final.events.map(({ kind }: { kind: string }) => kind)).toEqual(
      expect.arrayContaining(["labeled", "unlabeled", "unassigned", "renamed", "reopened"]),
    );
    expect(
      final.events
        .filter(({ actor }: { actor: { login: string } }) => actor.login === bob.email)
        .map(({ kind }: { kind: string }) => kind),
    ).toEqual(["state-changed", "closed", "state-changed", "reopened"]);
  });

  it("gets the next number, without gaps, from 50 concurrent creates", async () => {
    const scope = await newScope("RACE");
    // One of them fails, and must not use a number up.
    const failing = ada.api("POST", `${scope}/issues`, {
      title: "Bad",
      body: "",
      labels: [],
      assignees: [outsider.email],
    });
    const created = await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        create(scope, `Issue ${index}`, { labels: [`l${index % 3}`, "all"] }),
      ),
    );
    expect((await failing).status).toBe(400);
    const numbers = created.map((key) => Number(key.split("-")[1])).toSorted((a, b) => a - b);
    expect(numbers).toEqual(Array.from({ length: 50 }, (_, index) => index + 1));
    expect(await keys(scope, { labels: ["ALL"], limit: 200 })).toHaveLength(50);
  });

  it("pages its comments from the newest backwards, each page oldest first", async () => {
    const scope = await newScope("TALK");
    const path = `${scope}/issues/${await create(scope, "Long")}`;
    for (let index = 1; index <= 53; index++) {
      await ada.api("POST", `${path}/comments`, { body: `c${index}` });
    }
    const detail = (await ada.api("GET", path)).json;
    const bodies = (page: { comments: Array<{ body: string }> }) =>
      page.comments.map(({ body }) => body);
    expect(bodies(detail)).toEqual(Array.from({ length: 50 }, (_, index) => `c${index + 4}`));
    const cursor = encodeURIComponent(detail.commentsCursor);
    const older = (await ada.api("GET", `${path}/comments?cursor=${cursor}`)).json;
    expect(bodies(older)).toEqual(["c1", "c2", "c3"]);
    expect(older.nextCursor).toBeNull();
    expect((await ada.api("GET", `${path}/comments?cursor=nonsense`)).status).toBe(400);
  });
});

describe("a listing", () => {
  it("pages through issues with equal timestamps exactly once", async () => {
    const scope = await newScope("PAGE");
    await Promise.all(Array.from({ length: 7 }, (_, index) => create(scope, `Issue ${index}`)));
    const at = sql`'2026-01-02T03:04:05.678Z'::timestamptz`;
    await cloud.db.update(issues).set({ createdAt: at, updatedAt: at });
    for (const sort of ["created", "updated"]) {
      const seen: Array<string> = [];
      let cursor: string | undefined;
      do {
        const page = (await list(scope, { sort, limit: 3, ...(cursor && { cursor }) })).json;
        seen.push(...page.items.map(({ key }: { key: string }) => key));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(seen).toEqual([7, 6, 5, 4, 3, 2, 1].map((number) => `PAGE-${number}`));
    }
    const { nextCursor } = (await list(scope, { limit: 3 })).json;
    expect((await list(scope, { sort: "updated", cursor: nextCursor })).status).toBe(400);
    const valid = JSON.parse(Buffer.from(nextCursor, "base64url").toString());
    const altered = [
      { at: "2026-02-30T00:00:00.000Z" },
      { at: "0000-01-01T00:00:00.000Z" },
      { number: -1 },
      { number: 2 ** 31 },
    ];
    for (const change of altered) {
      const cursor = Buffer.from(JSON.stringify({ ...valid, ...change })).toString("base64url");
      expect((await list(scope, { sort: "created", cursor })).status).toBe(400);
    }
  });

  it("filters by text, number, labels, state and involvement", async () => {
    const scope = await newScope("FIND");
    const percent = await create(scope, "100% broken", { labels: ["bug", "ui"] });
    const assigned = await create(scope, "Plain", { labels: ["bug"], assignees: [bob.email] });
    const mention = await create(scope, "Ask", { body: `cc @${bob.email}` });
    const byBob = await create(scope, "From Bob", {}, bob);
    await ada.api("POST", `${scope}/issues/${assigned}/state`, { state: "Done" });

    expect(await keys(scope, { query: "0% b" })).toEqual([percent]);
    expect(await keys(scope, { query: "%" })).toEqual([percent]);
    for (const query of ["2", "#2", "find-2"]) {
      expect(await keys(scope, { query })).toContain(assigned);
    }
    expect(await keys(scope, { labels: ["BUG", "ui"] })).toEqual([percent]);
    expect(await keys(scope, { state: "closed" })).toEqual([assigned]);
    expect(await keys(scope, { state: "open", labels: ["bug"] })).toEqual([percent]);
    expect(await keys(scope, { assignee: bob.email.toUpperCase() })).toEqual([assigned]);
    expect(await keys(scope, { involvement: "assigned" }, bob)).toEqual([assigned]);
    expect(await keys(scope, { involvement: "authored" }, bob)).toEqual([byBob]);
    expect(await keys(scope, { involvement: "mentioned" }, bob)).toEqual([mention]);

    const candidates = (await viewer.api("GET", `${scope}/candidates?query=bo`)).json;
    expect(candidates.labels.map(({ name }: { name: string }) => name)).toEqual(["bug", "ui"]);
    expect(candidates.assignees).toMatchObject([{ login: bob.email }]);
  });
});

describe("thread links", () => {
  it("belong to the machine that holds the thread, which mirrors them in bulk", async () => {
    const scope = await newScope("LINK");
    const [one, two] = [await create(scope, "One"), await create(scope, "Two")];
    const foreignScope = (await outsider.api("GET", "/v1/issue-scopes")).json.scopes[0].key;
    const foreign = await create(`/v1/issue-scopes/${foreignScope}`, "Foreign", {}, outsider);
    const machine = makeMachine();
    const { environmentCredential } = await cloud.link(ada, machine);
    const host = cloud.client({ authorization: `Bearer ${environmentCredential}` });
    const { environmentId } = machine;
    const links = async (key: string) =>
      (await bob.api("GET", `${scope}/issues/${key}/thread-links`)).json.links;

    const link = {
      environmentId,
      threadId: "thread-1",
      canonicalRepoKey: "github.com/a/b",
      source: "manual",
    };
    const path = `${scope}/issues/${one}/thread-links`;
    expect((await bob.api("POST", path, link)).status).toBe(403);
    expect((await ada.api("POST", path, link)).status).toBe(204);
    expect(await links(one)).toEqual([
      { ...link, environmentLabel: machine.descriptor.label, linkedAt: expect.any(String) },
    ]);

    const sync = (requested: ReadonlyArray<readonly [string, string, string]>, by = host) =>
      by("PUT", `/v1/orgs/${ada.orgId}/environments/${environmentId}/thread-links`, {
        links: requested.map(([scopeKey, issueKey, threadId]) => ({
          scopeKey,
          issueKey,
          threadId,
          canonicalRepoKey: null,
          source: "agent",
        })),
      });
    const synced = await sync([
      ["LINK", two, "thread-2"],
      ["LINK", "LINK-99", "thread-2"],
      [foreignScope, foreign, "thread-3"],
    ]);
    expect(synced.json.skipped).toEqual([
      { issueKey: "LINK-99", threadId: "thread-2" },
      { issueKey: foreign, threadId: "thread-3" },
    ]);
    expect(await links(one)).toEqual([]);
    expect(await links(two)).toMatchObject([{ threadId: "thread-2", source: "agent" }]);
    expect((await sync([], bob.api)).status).toBe(403);

    // The credential reaches the org the machine is linked to, and no other.
    expect((await host("GET", `${scope}/issues/${one}`)).status).toBe(200);
    expect((await host("GET", "/v1/orgs")).json.orgs).toHaveLength(1);
    const query = new URLSearchParams({ environmentId, threadId: "thread-2" });
    const unlinked = await host("DELETE", `${scope}/issues/${two}/thread-links?${query}`);
    expect(unlinked.status).toBe(204);
    expect(await links(two)).toEqual([]);
  });
});

describe("a machine's credential", () => {
  it("reaches the org it is linked to, and not the others of its owner", async () => {
    const scope = await newScope("TWO");
    const key = await create(scope, "Theirs");
    expect((await bob.api("GET", `${scope}/issues/${key}`)).status).toBe(200);
    const [own] = (await bob.api("GET", "/v1/issue-scopes")).json.scopes.filter(
      ({ orgId }: { orgId: string }) => orgId === bob.orgId,
    );
    await bob.auth("POST", "/api/auth/organization/set-active", { organizationId: bob.orgId });
    const { environmentCredential } = await cloud.link(bob, makeMachine());
    const host = cloud.client({ authorization: `Bearer ${environmentCredential}` });

    const orgs = (await host("GET", "/v1/orgs")).json.orgs as Array<{ id: string }>;
    expect(orgs.map(({ id }) => id)).toEqual([bob.orgId]);
    const scopes = (await host("GET", "/v1/issue-scopes")).json.scopes as Array<{ key: string }>;
    expect(scopes.map((visible) => visible.key)).toEqual([own.key]);
    for (const [method, path, body] of [
      ["GET", `${scope}/issues?state=all&involvement=all&sort=created&limit=50`],
      ["GET", `${scope}/issues/${key}`],
      ["GET", `${scope}/candidates`],
      ["POST", `${scope}/issues`, { title: "Mine", body: "", labels: [], assignees: [] }],
      ["POST", `${scope}/issues/${key}/comments`, { body: "hi" }],
      ["GET", `/v1/orgs/${ada.orgId}/repo-bindings`],
      ["GET", `/v1/orgs/${ada.orgId}/issues/stream`],
    ] as const) {
      expect((await host(method, path, body)).status, `${method} ${path}`).toBe(404);
    }
  });
});

describe("an API key", () => {
  it("of someone who does not manage the org stops where the org refuses it", async () => {
    const scope = await newScope("KEYS");
    await create(scope, "Found with a key");
    const keyOf = async (who: CloudUser) => {
      const reply = await who.auth("POST", "/api/auth/api-key/create", { name: "ci" });
      expect(reply.status, reply.text).toBe(200);
      return cloud.client({ authorization: `Bearer ${reply.json.key}` });
    };
    const [adas, bobs, veras] = await Promise.all([ada, bob, viewer].map(keyOf));
    const setAllowed = async (allowMemberApiKeys: boolean) => {
      const path = `/v1/admin/orgs/${ada.orgId}/settings`;
      expect((await ada.api("PATCH", path, { allowMemberApiKeys })).status).toBe(200);
    };
    const issuesPath = `${scope}/issues?state=all&involvement=all&sort=created&limit=50`;
    const orgsOf = async (call: typeof adas) =>
      ((await call!("GET", "/v1/orgs")).json.orgs as Array<{ id: string }>).map(({ id }) => id);
    const reads = [issuesPath, `${scope}/issues/KEYS-1`, `/v1/orgs/${ada.orgId}/issues/stream`];

    expect((await bobs!("GET", issuesPath)).status).toBe(200);
    await setAllowed(false);
    for (const call of [bobs!, veras!]) {
      for (const path of reads) {
        expect(await call("GET", path), path).toMatchObject({
          status: 403,
          json: { detail: "Personal API keys are disabled for this organization." },
        });
      }
      const draft = { title: "x", body: "", labels: [], assignees: [] };
      expect((await call("POST", `${scope}/issues`, draft)).status).toBe(403);
      // It still works in the orgs that allow it.
      expect(await orgsOf(call)).toHaveLength(1);
      expect(await orgsOf(call)).not.toContain(ada.orgId);
    }
    expect((await adas!("GET", issuesPath)).status).toBe(200);
    expect(await orgsOf(adas)).toContain(ada.orgId);
    expect((await bob.api("GET", issuesPath)).status).toBe(200);
    await setAllowed(true);
    expect((await bobs!("GET", issuesPath)).status).toBe(200);
  });
});

describe("the event stream", () => {
  it("starts with a reset, then names each changed issue once it can be read", async () => {
    const scope = await newScope("LIVE");
    const { request, response } = cloud.open("GET", `/v1/orgs/${ada.orgId}/issues/stream`, {
      headers: { authorization: `Bearer ${viewer.jwt}` },
    });
    request.end();
    const incoming = await response;
    expect(incoming.headers["content-type"]).toContain("text/event-stream");
    const events = (async function* () {
      let buffer = "";
      for await (const chunk of incoming) {
        const parts = (buffer + String(chunk)).split("\n\n");
        buffer = parts.pop()!;
        for (const part of parts) {
          const data = /^data: ?(.*)$/m.exec(part);
          if (data) yield JSON.parse(data[1]!);
        }
      }
    })();
    const next = async () => (await events.next()).value;
    expect(await next()).toEqual({ type: "reset" });

    // Another org's change is not announced here.
    const foreignScope = (await outsider.api("GET", "/v1/issue-scopes")).json.scopes[0].key;
    await create(`/v1/issue-scopes/${foreignScope}`, "Elsewhere", {}, outsider);
    const key = await create(scope, "Watched");
    expect(await next()).toEqual({ type: "issue", scopeKey: "LIVE", issueKey: key });
    await bob.api("POST", `${scope}/issues/${key}/comments`, { body: "hi" });
    expect(await next()).toEqual({ type: "issue", scopeKey: "LIVE", issueKey: key });
    expect((await viewer.api("GET", `${scope}/issues/${key}`)).json.commentCount).toBe(1);
    request.destroy();
    incoming.on("error", () => {});
  });

  it("ends at the next check once its credential no longer holds", () =>
    Effect.gen(function* () {
      const { open } = yield* IssueStream.IssueStream;
      const events = yield* open(
        { userId: ada.id, environment: null, viaApiKey: false, signIn: null },
        ada.orgId,
        Effect.succeed(false),
      );
      const reader = yield* Effect.forkChild(Stream.runDrain(events));
      yield* TestClock.adjust("24 seconds");
      expect(reader.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(reader);
    }).pipe(
      Effect.provide(
        IssueStream.layer.pipe(
          Layer.provide(IssueAccess.layer),
          Layer.provide(Layer.sync(CloudDb.CloudDb, () => CloudDb.make(cloud.db))),
          Layer.merge(TestClock.layer()),
        ),
      ),
      Effect.runPromise,
    ));
});
