/** What an org's managers may change about its issues, and what the issues keep through it. */
import type { Cloud, CloudUser } from "@cabricode/cloud/testkit/cloudServer";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";

import { done, type Instance, startInstance } from "./instance.ts";

let instance: Instance;
let cloud: Cloud;
let owner: CloudUser;
/** Writes issues in the org, and manages nothing in it. */
let member: CloudUser;
let keys = 0;
let key: string;
/** The scope as its managers reach it, and as everyone in the org does. */
let managed: string;
let scope: string;
beforeAll(async () => {
  instance = await startInstance();
  ({ cloud } = instance);
  owner = await cloud.signUp("Olive");
  member = await cloud.signUp("Mel");
  await cloud.join(owner, member, "member");
});
afterAll(() => cloud.stop());
beforeEach(async () => {
  key = `KEY${++keys}`;
  managed = `/v1/admin/orgs/${owner.orgId}/issue-scopes/${key}`;
  scope = `/v1/issue-scopes/${key}`;
  const scopes = `/v1/admin/orgs/${owner.orgId}/issue-scopes`;
  await done(owner.api("POST", scopes, { key, name: "Web" }));
  expect((await owner.api("POST", scopes, { key, name: "Again" })).status).toBe(409);
});

const newIssue = async (title: string, state?: string, labels: ReadonlyArray<string> = []) => {
  const input = { title, body: "", labels, assignees: [] };
  const created = (await done(member.api("POST", `${scope}/issues`, input))).json.key as string;
  if (state) await done(member.api("POST", `${scope}/issues/${created}/state`, { state }));
  return created;
};
/** The issues' own rows, in order. */
const issues = () =>
  instance.rows(
    `select issue.title, state_name, state_category, close_reason, closed_at, issue.updated_at
     from cabricode_issues issue join cabricode_issue_scopes scope on scope.id = issue.scope_id
     where scope.key = '${key}' order by number`,
  );
const detail = async () => (await done(owner.api("GET", managed))).json;

describe("a scope", () => {
  const offered = async () =>
    (await done(member.api("GET", "/v1/issue-scopes"))).json.scopes.find(
      (each: { key: string }) => each.key === key,
    );

  it("can be renamed, archived to read alone, and brought back", async () => {
    const issue = await newIssue("Kept");
    const path = `${scope}/issues/${issue}`;
    await done(owner.api("PATCH", managed, { name: "Website" }));
    expect(await offered()).toMatchObject({ name: "Website" });
    const binding = { canonicalRepoKey: `github.com/acme/${key}`, scopeKey: key };
    const bindings = `/v1/orgs/${owner.orgId}/repo-bindings`;

    const archived = (await done(owner.api("PATCH", managed, { archived: true }))).json;
    expect(archived).toMatchObject({ archivedAt: expect.any(String), issueCount: 1 });
    expect(await offered()).toBeUndefined();
    const before = await issues();
    // Nobody writes there, not even who archived it.
    for (const who of [owner, member]) {
      const writes = [
        ["POST", `${scope}/issues`, { title: "x", body: "", labels: [], assignees: [] }],
        ["PATCH", path, { title: "x" }],
        ["POST", `${path}/state`, { state: "Done" }],
        ["POST", `${path}/comments`, { body: "x" }],
      ] as const;
      for (const [method, target, body] of writes) {
        expect((await who.api(method, target, body)).status, `${method} ${target}`).toBe(403);
      }
      expect((await done(who.api("GET", path))).json).toMatchObject({ title: "Kept" });
    }
    expect((await owner.api("PUT", bindings, binding)).status).toBe(400);
    expect(await issues()).toEqual(before);

    await done(owner.api("PATCH", managed, { archived: false }));
    expect(await offered()).toMatchObject({ name: "Website" });
    await done(owner.api("PUT", bindings, binding));
    await done(member.api("PATCH", path, { title: "Changed" }));
  });
});

describe("workflow states", () => {
  interface State {
    readonly name: string;
    readonly kind: string;
    readonly previousName?: string;
  }
  const FLOW: ReadonlyArray<State> = [
    { name: "Todo", kind: "unstarted" },
    { name: "Doing", kind: "started" },
    { name: "Done", kind: "completed" },
  ];
  const names = async () =>
    ((await detail()).states as ReadonlyArray<State>).map(({ name }) => name);
  const setStates = async (states: ReadonlyArray<State>, expected?: ReadonlyArray<string>) =>
    owner.api("PUT", `${managed}/states`, { expected: expected ?? (await names()), states });
  beforeEach(() => done(setStates(FLOW)));

  it("swap their names in one step, with their issues", async () => {
    await newIssue("One", "Todo");
    await newIssue("Two", "Doing");
    const before = await issues();
    await done(
      setStates([
        { name: "Doing", kind: "unstarted", previousName: "Todo" },
        { name: "Todo", kind: "started", previousName: "Doing" },
        FLOW[2]!,
      ]),
    );
    expect(await issues()).toEqual([
      { ...before[0], state_name: "Doing" },
      { ...before[1], state_name: "Todo" },
    ]);
  });

  it("close and open their issues with their kind, and leave the order alone", async () => {
    await newIssue("Moves", "Doing");
    await newIssue("Newest", "Todo");
    const before = await issues();
    const kindOfDoing = (kind: string) =>
      done(setStates(FLOW.map((state) => (state.name === "Doing" ? { ...state, kind } : state))));
    const listed = async (state: string) =>
      (
        await done(
          member.api("GET", `${scope}/issues?state=${state}&involvement=all&sort=updated&limit=10`),
        )
      ).json.items.map(({ title }: { title: string }) => title);
    expect(await listed("open")).toEqual(["Newest", "Moves"]);

    await kindOfDoing("canceled");
    const [moved, other] = await issues();
    expect(moved).toMatchObject({
      state_category: "closed",
      close_reason: "canceled",
      updated_at: before[0]!.updated_at,
    });
    expect(moved!.closed_at).not.toBeNull();
    expect(other).toEqual(before[1]);
    expect(await listed("open")).toEqual(["Newest"]);
    expect(await listed("all")).toEqual(["Newest", "Moves"]);

    await kindOfDoing("started");
    expect(await issues()).toEqual(before);
  });

  it("stay while an issue has one, and when someone else changed the list", async () => {
    await newIssue("One", "Doing");
    const without = FLOW.filter(({ name }) => name !== "Doing");
    expect((await setStates(without)).status).toBe(409);
    const stale = await names();
    await done(setStates([...FLOW, { name: "Dropped", kind: "canceled" }]));
    expect((await setStates(FLOW, stale)).status).toBe(409);
    expect(await names()).toEqual(["Todo", "Doing", "Done", "Dropped"]);
    expect((await issues())[0]).toMatchObject({ state_name: "Doing" });
  });
});

describe("labels and templates", () => {
  it("are kept by managers, and a deleted label leaves everything that had it", async () => {
    const labels = `${managed}/labels`;
    const newLabel = async (name: string) =>
      (await done(owner.api("POST", labels, { name, color: "ff0000" }))).json.id as string;
    const [bug, chore] = [await newLabel("Bug"), await newLabel("Chore")];
    expect((await owner.api("POST", labels, { name: "BUG", color: null })).status).toBe(409);
    await done(owner.api("PATCH", `${labels}/${bug}`, { name: "Defect" }));

    const templates = `${managed}/templates`;
    const input = { name: "Report", titlePrefix: "Bug: ", body: "Steps", labelIds: [bug, chore] };
    const template = (await done(owner.api("POST", templates, input))).json.id as string;
    expect((await owner.api("POST", templates, { ...input, name: "REPORT" })).status).toBe(409);
    const issue = await newIssue("One", undefined, ["Defect", "Chore"]);
    const read = async () => {
      const offered = (await done(member.api("GET", `${scope}/templates`))).json;
      const { labels: onIssue } = (await done(member.api("GET", `${scope}/issues/${issue}`))).json;
      return {
        templates: offered.templates.map((each: { labels: Array<string> }) => ({
          ...each,
          labels: each.labels.toSorted(),
        })),
        onIssue: onIssue.map(({ name }: { name: string }) => name).toSorted(),
      };
    };
    const offered = {
      key: template,
      name: "Report",
      about: "",
      title: "Bug: ",
      body: "Steps",
      assignees: [],
    };
    expect(await read()).toMatchObject({
      templates: [{ ...offered, about: expect.anything(), labels: ["Chore", "Defect"] }],
      onIssue: ["Chore", "Defect"],
    });

    await done(owner.api("DELETE", `${labels}/${bug}`));
    expect(await read()).toMatchObject({
      templates: [{ key: template, labels: ["Chore"] }],
      onIssue: ["Chore"],
    });
    expect((await detail()).labels.map(({ id }: { id: string }) => id)).toEqual([chore]);

    // What a replacement leaves out is gone.
    await done(owner.api("PUT", `${templates}/${template}`, { name: "Report", body: "Now" }));
    expect((await read()).templates).toMatchObject([{ title: "", body: "Now", labels: [] }]);
    await done(owner.api("DELETE", `${templates}/${template}`));
    expect((await read()).templates).toEqual([]);
    expect((await owner.api("DELETE", `${templates}/${template}`)).status).toBe(404);
  });
});
