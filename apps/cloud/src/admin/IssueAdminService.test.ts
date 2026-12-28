import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { auditLogs, issues, issueScopes } from "../persistence/schema.ts";
import { type Cloud, type CloudUser, startCloud } from "../testkit/cloudServer.ts";

let cloud: Cloud;
let ada: CloudUser;
let bob: CloudUser;
let keys = 0;
let key: string;
/** The scope's path for its managers, and the one for everyone. */
let admin: string;
let scope: string;
beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true });
  [ada, bob] = (await Promise.all(["Ada", "Bob"].map((name) => cloud.signUp(name)))) as [
    CloudUser,
    CloudUser,
  ];
  await cloud.join(ada, bob, "member");
});
afterAll(() => cloud.stop());
beforeEach(async () => {
  key = `KEY${++keys}`;
  admin = `/v1/admin/orgs/${ada.orgId}/issue-scopes/${key}`;
  scope = `/v1/issue-scopes/${key}`;
  const created = await ada.api("POST", `/v1/admin/orgs/${ada.orgId}/issue-scopes`, {
    key,
    name: "Web",
  });
  expect(created.json).toMatchObject({ key, name: "Web", archivedAt: null, issueCount: 0 });
});

const create = async (title: string, labels: ReadonlyArray<string> = []) => {
  const reply = await ada.api("POST", `${scope}/issues`, {
    title,
    body: "",
    labels,
    assignees: [],
  });
  expect(reply.status, reply.text).toBe(200);
  return reply.json.key as string;
};
const move = async (issue: string, state: string) => {
  const reply = await ada.api("POST", `${scope}/issues/${issue}/state`, { state });
  expect(reply.status, reply.text).toBe(204);
};
const read = async () => (await ada.api("GET", admin)).json;
type State = { name: string; kind: string; previousName?: string };
const states = async () => (await read()).states as Array<State & { issueCount: number }>;
const setStates = async (next: ReadonlyArray<State>, expected?: ReadonlyArray<string>) =>
  ada.api("PUT", `${admin}/states`, {
    expected: expected ?? (await states()).map(({ name }) => name),
    states: next,
  });
const rows = () =>
  cloud.db
    .select({ issue: issues })
    .from(issues)
    .innerJoin(issueScopes, eq(issueScopes.id, issues.scopeId))
    .where(eq(issueScopes.key, key as typeof issueScopes.$inferSelect.key))
    .orderBy(issues.number)
    .then((found) => found.map(({ issue }) => issue));
const audits = () =>
  cloud.db
    .select()
    .from(auditLogs)
    .where(sql`${auditLogs.metadata} ->> 'scopeKey' = ${key}`)
    .orderBy(auditLogs.createdAt);

const FLOW = [
  { name: "Todo", kind: "unstarted" },
  { name: "Doing", kind: "started" },
  { name: "Done", kind: "completed" },
  { name: "Dropped", kind: "canceled" },
];

describe("workflow states", () => {
  beforeEach(async () => {
    expect((await setStates(FLOW)).status).toBe(200);
  });

  it("swap names in one step, and their issues stay where they are", async () => {
    const [todo, doing] = [await create("One"), await create("Two")];
    await move(todo, "Todo");
    await move(doing, "Doing");
    const before = await rows();
    const swapped = await setStates([
      { name: "Doing", kind: "unstarted", previousName: "Todo" },
      { name: "Todo", kind: "started", previousName: "Doing" },
      ...FLOW.slice(2),
    ]);
    expect(swapped.json.states.slice(0, 2)).toEqual([
      { name: "Doing", kind: "unstarted", category: "open", closeReason: null, issueCount: 1 },
      { name: "Todo", kind: "started", category: "open", closeReason: null, issueCount: 1 },
    ]);
    const after = await rows();
    expect(after.map(({ stateName }) => stateName)).toEqual(["Doing", "Todo"]);
    // Nobody edited the issues.
    expect(after.map(({ updatedAt }) => updatedAt)).toEqual(
      before.map(({ updatedAt }) => updatedAt),
    );
  });

  it("open and close their issues when they change category", async () => {
    await move(await create("One"), "Doing");
    const [open] = await rows();
    expect(open).toMatchObject({ stateCategory: "open", closeReason: null, closedAt: null });
    const kindOfDoing = (kind: string) =>
      setStates(FLOW.map((state) => (state.name === "Doing" ? { ...state, kind } : state)));
    await kindOfDoing("canceled");
    const [closed] = await rows();
    expect(closed).toMatchObject({
      stateCategory: "closed",
      closeReason: "canceled",
      closedAt: expect.any(Date),
      updatedAt: open!.updatedAt,
    });
    await kindOfDoing("completed");
    expect((await rows())[0]).toMatchObject({
      closeReason: "completed",
      closedAt: closed!.closedAt,
    });
    await kindOfDoing("started");
    expect((await rows())[0]).toEqual(open);
  });

  it("cannot go while an issue has them, even an archived one", async () => {
    await move(await create("One"), "Doing");
    await cloud.db
      .update(issues)
      .set({ archivedAt: sql`now()` })
      .where(eq(issues.id, (await rows())[0]!.id));
    const without = FLOW.filter(({ name }) => name !== "Doing");
    const refused = await setStates(without);
    expect(refused.status).toBe(409);
    expect(refused.json.detail).toBe('"Doing" still has 1 issue. Move them first.');
    // A rename to something else takes them along.
    const renamed = await setStates([
      ...without,
      { name: "In progress", kind: "started", previousName: "Doing" },
    ]);
    expect(renamed.status).toBe(200);
    expect((await rows())[0]!.stateName).toBe("In progress");
    expect((await setStates(without)).status).toBe(409);
  });

  it("are refused as a list that cannot work, or that someone else changed", async () => {
    const [todo, , done] = FLOW as [State, State, State];
    for (const wrong of [
      [todo, done, { name: "TODO", kind: "backlog" }],
      [todo],
      [done],
      [todo, done, { name: "New", kind: "started", previousName: "Nope" }],
      [
        { ...todo, previousName: "Doing" },
        { ...done, previousName: "Doing" },
      ],
    ]) {
      expect((await setStates(wrong)).status).toBe(400);
    }
    expect((await setStates(FLOW, ["Todo", "Done"])).status).toBe(409);
    expect((await states()).map(({ name }) => name)).toEqual(FLOW.map(({ name }) => name));
  });

  it("are never lost to an issue that moves meanwhile", async () => {
    const issue = await create("One");
    const without = FLOW.filter(({ name }) => name !== "Doing");
    const [moved, removed] = await Promise.all([
      ada.api("POST", `${scope}/issues/${issue}/state`, { state: "Doing" }),
      setStates(
        without,
        FLOW.map(({ name }) => name),
      ),
    ]);
    // Whichever came first, the other one saw it.
    expect([
      [204, 409],
      [400, 200],
    ]).toContainEqual([moved.status, removed.status]);
    const names = (await states()).map(({ name }) => name);
    expect(names).toContain((await rows())[0]!.stateName);
  });
});

describe("an archived scope", () => {
  it("can still be read, and nothing else until it is unarchived", async () => {
    const issue = await create("Kept");
    const binding = { canonicalRepoKey: `github.com/acme/${key}`, scopeKey: key };
    const bindings = `/v1/orgs/${ada.orgId}/repo-bindings`;
    expect((await ada.api("PUT", bindings, binding)).status).toBe(204);
    const archived = await ada.api("PATCH", admin, { archived: true, name: "Old web" });
    expect(archived.json).toMatchObject({
      name: "Old web",
      archivedAt: expect.any(String),
      issueCount: 1,
    });

    const path = `${scope}/issues/${issue}`;
    const permissions = (await ada.api("GET", path)).json.viewerPermissions as object;
    expect(new Set(Object.values(permissions))).toEqual(new Set([false]));
    expect((await ada.api("GET", `${scope}/templates`)).status).toBe(200);
    const writes = await Promise.all([
      ada.api("POST", `${scope}/issues`, { title: "x", body: "", labels: [], assignees: [] }),
      ada.api("PATCH", path, { title: "x" }),
      ada.api("POST", `${path}/state`, { state: "Done" }),
      ada.api("POST", `${path}/comments`, { body: "hi" }),
    ]);
    expect(writes.map(({ status, json }) => [status, json.detail])).toEqual(
      writes.map(() => [403, "This scope is archived."]),
    );
    const listed = async () =>
      ((await ada.api("GET", "/v1/issue-scopes")).json.scopes as Array<{ key: string }>).some(
        (each) => each.key === key,
      );
    expect(await listed()).toBe(false);
    expect((await ada.api("GET", bindings)).json.bindings).not.toContainEqual(binding);
    expect((await ada.api("PUT", bindings, binding)).status).toBe(400);
    const { scopes } = (await ada.api("GET", `/v1/admin/orgs/${ada.orgId}/issue-scopes`)).json;
    expect(scopes).toContainEqual(archived.json);

    expect((await ada.api("PATCH", admin, { archived: false })).json.archivedAt).toBeNull();
    expect(await listed()).toBe(true);
    expect((await ada.api("PATCH", path, { title: "x" })).status).toBe(204);
    expect((await audits()).map(({ action }) => action).toSorted()).toEqual([
      "issue_scope.archived",
      "issue_scope.renamed",
      "issue_scope.unarchived",
      "repo_binding.set",
    ]);
    expect((await ada.api("PATCH", admin, {})).status).toBe(400);
  });
});

describe("labels", () => {
  it("are created, renamed and deleted, with unique names", async () => {
    const labels = `${admin}/labels`;
    const bug = await ada.api("POST", labels, { name: "Bug", color: "FF0000" });
    expect(bug.json).toEqual({
      id: expect.any(String),
      name: "Bug",
      color: "#ff0000",
      issueCount: 0,
    });
    expect((await ada.api("POST", labels, { name: "bug", color: null })).status).toBe(409);
    expect((await ada.api("POST", labels, { name: "Red", color: "red" })).status).toBe(400);
    const chore = (await ada.api("POST", labels, { name: "Chore", color: null })).json;
    const path = (id: string) => `${labels}/${id}`;
    expect((await ada.api("PATCH", path(chore.id), { name: "BUG" })).status).toBe(409);
    await create("One", ["Bug"]);
    expect((await ada.api("PATCH", path(bug.json.id), { name: "bug", color: null })).json).toEqual({
      ...bug.json,
      name: "bug",
      color: null,
      issueCount: 1,
    });
    expect((await ada.api("PATCH", path(chore.id), {})).status).toBe(400);
    expect((await ada.api("DELETE", path(bug.json.id))).json).toEqual({ deleted: true });
    for (const gone of [bug.json.id, "not-a-uuid"]) {
      expect((await ada.api("DELETE", path(gone))).status).toBe(404);
    }
    // Another scope's label is not found through this one.
    const other = `/v1/admin/orgs/${ada.orgId}/issue-scopes`;
    await ada.api("POST", other, { key: `${key}B`, name: "Other" });
    expect((await ada.api("DELETE", `${other}/${key}B/labels/${chore.id}`)).status).toBe(404);
    expect((await read()).labels).toEqual([chore]);
  });
});

describe("templates", () => {
  it("are managed by the org, and offered to whoever writes an issue", async () => {
    const label = (await ada.api("POST", `${admin}/labels`, { name: "Bug", color: null })).json;
    const templates = `${admin}/templates`;
    const input = {
      name: "Bug report",
      description: "Something is broken",
      titlePrefix: "Bug: ",
      body: "Secret steps to reproduce",
      labelIds: [label.id],
    };
    const created = await ada.api("POST", templates, input);
    expect(created.json).toMatchObject(input);
    expect((await ada.api("POST", templates, { ...input, name: "BUG REPORT" })).status).toBe(409);
    for (const labelIds of [["nope"], ["00000000-0000-4000-8000-000000000000"]]) {
      expect((await ada.api("POST", templates, { ...input, name: "Other", labelIds })).status).toBe(
        400,
      );
    }
    expect((await bob.api("GET", `${scope}/templates`)).json).toEqual({
      templates: [
        {
          key: created.json.id,
          name: "Bug report",
          about: "Something is broken",
          title: "Bug: ",
          body: "Secret steps to reproduce",
          labels: ["Bug"],
          assignees: [],
        },
      ],
      blankIssuesEnabled: true,
    });

    const path = `${templates}/${created.json.id}`;
    // What is left out is cleared.
    expect((await ada.api("PUT", path, { name: "Bug report", body: "Steps" })).json).toMatchObject({
      name: "Bug report",
      description: null,
      titlePrefix: null,
      body: "Steps",
      labelIds: [],
    });
    expect((await ada.api("DELETE", path)).json).toEqual({ deleted: true });
    expect((await ada.api("PUT", path, { name: "Bug report", body: "" })).status).toBe(404);
    const audited = await audits();
    expect(audited.map(({ action }) => action)).toEqual([
      "issue_label.created",
      "issue_template.created",
      "issue_template.updated",
      "issue_template.deleted",
    ]);
    expect(JSON.stringify(audited)).not.toMatch(/steps/i);
  });
});

it("tells open clients to load everything again", async () => {
  const { request, response } = cloud.open("GET", `/v1/orgs/${ada.orgId}/issues/stream`, {
    headers: { authorization: `Bearer ${bob.jwt}` },
  });
  request.end();
  const incoming = await response;
  incoming.on("error", () => {});
  const resets = (async function* () {
    for await (const chunk of incoming) {
      for (const _ of String(chunk).matchAll(/"reset"/g)) yield "reset";
    }
  })();
  expect((await resets.next()).value).toBe("reset");
  await ada.api("PATCH", admin, { name: "Renamed" });
  expect((await resets.next()).value).toBe("reset");
  request.destroy();
});
