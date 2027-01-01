/**
 * Issues that start agents: the rules, who may start one by hand, the machine that takes the work,
 * and the messages from Slack and from scripts that file issues.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- signs messages as Slack and scripts do.
import * as NodeCrypto from "node:crypto";

import {
  type CloudUser,
  epochSeconds as now,
  makeMachine,
} from "@cabricode/cloud/testkit/cloudServer";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { failAbandonedDispatches } from "../../apps/cloud/src/issues/dispatches.ts";
import { reencryptSecrets } from "../../apps/cloud/src/reencryptSecrets.ts";
import { createDatabase } from "../../apps/cloud/src/testkit/realPostgres.ts";
import { done, type Instance, startInstance } from "./instance.ts";

const SERVER = process.env.CABRICODE_TEST_POSTGRES_URL ?? "";
const DISPATCH_MIGRATION = "20261230071714";
const SLACK_SECRET = "8f742231b10e8888abcd99yyyzzz85a5";

let instance: Instance;
let owner: CloudUser;
let member: CloudUser;
let viewer: CloudUser;
let outsider: CloudUser;

const admin = (who: CloudUser, path: string) => `/v1/admin/orgs/${who.orgId}/${path}`;
/** A machine that `who` links, and what it sends with its own credential. */
const linkMachine = async (who: CloudUser, { cloud }: Pick<Instance, "cloud"> = instance) => {
  const machine = makeMachine();
  const { environmentId } = machine;
  const { environmentCredential } = await cloud.link(who, machine);
  const send = cloud.client({ authorization: `Bearer ${environmentCredential}` });
  const at = `/v1/environments/${environmentId}/dispatches`;
  return {
    environmentId,
    label: machine.descriptor.label,
    send,
    queued: async (): Promise<Array<Record<string, any>>> =>
      (await done(send("GET", at))).json.dispatches,
    claim: (id: string) => send("POST", `${at}/${id}/claim`),
    complete: (id: string, body: object) => send("POST", `${at}/${id}/complete`, body),
  };
};
type LinkedMachine = Awaited<ReturnType<typeof linkMachine>>;

let scopes = 0;
/** A scope of its own, so that no test meets another's rules. */
const newScope = async (who: CloudUser = owner) => {
  const key = `DIS${++scopes}`;
  await done(who.api("POST", `/v1/orgs/${who.orgId}/issue-scopes`, { key, name: key }));
  return key;
};
const newRule = async (
  scopeKey: string,
  machine: Pick<LinkedMachine, "environmentId">,
  change: object = {},
  by = owner,
) =>
  (
    await done(
      by.api("POST", admin(owner, "dispatch-rules"), {
        scopeKey,
        name: "Fix it",
        triggerType: "manual",
        targetEnvironmentId: machine.environmentId,
        promptTemplate: "Work on {{issue.key}}",
        ...change,
      }),
    )
  ).json;
const newIssue = async (scopeKey: string, change: object = {}, by = owner) =>
  (
    await done(
      by.api("POST", `/v1/issue-scopes/${scopeKey}/issues`, {
        title: "Login fails",
        body: "On Safari.",
        labels: [],
        assignees: [],
        ...change,
      }),
    )
  ).json.key as string;
const issuePath = (issueKey: string) =>
  `/v1/issue-scopes/${issueKey.split("-")[0]}/issues/${issueKey}`;
const setLabels = (issueKey: string, labels: ReadonlyArray<string>) =>
  done(owner.api("PATCH", issuePath(issueKey), { labels }));
const start = (by: CloudUser, issueKey: string, body: object) =>
  by.api("POST", `${issuePath(issueKey)}/dispatch`, body);
const dispatchesOf = async (scopeKey: string): Promise<Array<Record<string, any>>> =>
  (await done(owner.api("GET", admin(owner, `dispatches?scopeKey=${scopeKey}`)))).json.items;
const promptsOf = async (scopeKey: string) =>
  (
    await instance.rows(`
      select d.prompt_rendered from cabricode_issue_dispatches d
      join cabricode_issue_scopes s on s.id = d.scope_id
      where s.key = '${scopeKey}' order by d.created_at, d.id`)
  ).map(({ prompt_rendered }) => prompt_rendered);
const shareWithOrg = (machine: LinkedMachine, who = owner) =>
  done(
    who.api("PATCH", admin(who, `environments/${machine.environmentId}/ownership`), {
      ownershipMode: "org",
    }),
  );

let colleagues = 0;
/** Someone new in the owner's org. */
const newColleague = async (role: string) => {
  const who = await instance.cloud.signUp(`Colleague${++colleagues}`);
  await instance.cloud.join(owner, who, role);
  return who;
};
const memberPath = async (who: CloudUser) => {
  const { members } = (await done(owner.api("GET", admin(owner, "members")))).json;
  const { id } = members.find(({ userId }: { userId: string }) => userId === who.id);
  return admin(owner, `members/${id}`);
};
const setRole = async (who: CloudUser, role: string) =>
  done(owner.api("PATCH", `${await memberPath(who)}/role`, { role }));
const remove = async (who: CloudUser) => done(owner.api("DELETE", await memberPath(who)));
const ban = (who: CloudUser) =>
  done(instance.root.api("POST", `/v1/admin/users/${who.id}/ban`, {}));

beforeAll(async () => {
  instance = await startInstance();
  const { cloud } = instance;
  owner = await cloud.signUp("Olive");
  member = await cloud.signUp("Mia");
  viewer = await cloud.signUp("Vic");
  outsider = await cloud.signUp("Oscar");
  await cloud.join(owner, member, "member");
  await cloud.join(owner, viewer, "viewer");
});
afterAll(() => instance.cloud.stop());

describe("a dispatch rule", () => {
  it("is made, replaced and deleted, and the audit log says so without its prompt", async () => {
    const machine = await linkMachine(owner);
    const scopeKey = await newScope();
    const made = await newRule(scopeKey, machine, {
      triggerType: "label_added",
      triggerLabel: "agent",
      promptTemplate: "A secret plan for {{issue.key}}",
      defaultProvider: "codex",
      defaultModel: "gpt-5",
    });
    expect(made).toMatchObject({
      scopeKey,
      triggerLabel: "agent",
      targetEnvironmentLabel: machine.label,
      defaultProvider: "codex",
      enabled: true,
      createdByUserId: owner.id,
    });
    const list = async () =>
      (await done(owner.api("GET", admin(owner, `dispatch-rules?scopeKey=${scopeKey}`)))).json
        .rules;
    expect(await list()).toEqual([made]);

    const path = admin(owner, `dispatch-rules/${made.id}`);
    const next = {
      scopeKey,
      name: "By hand",
      triggerType: "manual",
      targetEnvironmentId: machine.environmentId,
      promptTemplate: "Do it",
      enabled: false,
    };
    const replaced = (await done(owner.api("PUT", path, next))).json;
    // What a replacement leaves out is gone.
    expect(replaced).toMatchObject({
      ...next,
      id: made.id,
      triggerLabel: null,
      defaultModel: null,
    });
    expect((await owner.api("PUT", path, { ...next, scopeKey: await newScope() })).status).toBe(
      400,
    );
    await done(owner.api("DELETE", path));
    expect(await list()).toEqual([]);
    expect((await owner.api("DELETE", path)).status).toBe(404);

    for (const action of ["created", "updated", "deleted"]) {
      const [entry] = await instance.audit(`dispatch_rule.${action}`);
      expect(entry).toMatchObject({ targetId: made.id, actorUserId: owner.id });
      expect(JSON.stringify(entry)).not.toContain("secret plan");
    }
  });

  it("has a label exactly when it waits for one, a prompt, and a machine of the org", async () => {
    const machine = await linkMachine(owner);
    const foreign = await linkMachine(outsider);
    const scopeKey = await newScope();
    const rule = {
      scopeKey,
      name: "Fix it",
      triggerType: "manual",
      targetEnvironmentId: machine.environmentId,
      promptTemplate: "Go",
    };
    const refused = {
      "no label": { triggerType: "label_added" },
      "a label for nothing": { triggerLabel: "agent" },
      "an unknown trigger": { triggerType: "always" },
      "a long name": { name: "n".repeat(121) },
      "an empty prompt": { promptTemplate: " " },
      "a long prompt": { promptTemplate: "p".repeat(8_193) },
      "a long provider": { defaultProvider: "p".repeat(65) },
      "a long model": { defaultModel: "m".repeat(129) },
      "another org's machine": { targetEnvironmentId: foreign.environmentId },
      "no such machine": { targetEnvironmentId: "nowhere" },
    };
    for (const [name, change] of Object.entries(refused)) {
      const reply = await owner.api("POST", admin(owner, "dispatch-rules"), { ...rule, ...change });
      expect(reply.status, name).toBe(400);
    }
    expect(
      (await owner.api("POST", admin(owner, "dispatch-rules"), { ...rule, scopeKey: "NOPE" }))
        .status,
    ).toBe(404);
  });

  it("does not hand someone's own machine to an admin who may not operate it", async () => {
    const { cloud } = instance;
    const manager = await cloud.signUp("Manny");
    await cloud.join(owner, manager, "admin");
    const machine = await linkMachine(member);
    const scopeKey = await newScope();
    const rule = {
      scopeKey,
      name: "Fix it",
      triggerType: "issue_created",
      targetEnvironmentId: machine.environmentId,
      promptTemplate: "Go",
    };
    const make = () => manager.api("POST", admin(owner, "dispatch-rules"), rule);
    expect((await make()).status).toBe(403);
    const grants = admin(owner, `environments/${machine.environmentId}/grants`);
    const grant = { subjectType: "user", subjectId: manager.id, accessLevel: "operate" };
    const { id: grantId } = (await done(owner.api("POST", grants, grant))).json;
    await done(make());
    await newIssue(scopeKey);
    expect(await dispatchesOf(scopeKey)).toHaveLength(1);
    // The rule acts for its maker, and ends with what they may do.
    await done(owner.api("DELETE", `${grants}/${grantId}`));
    await newIssue(scopeKey);
    expect(await dispatchesOf(scopeKey)).toHaveLength(1);
  });

  it("sends an owner's machine work only from an owner, also when it is the org's", async () => {
    const manager = await newColleague("admin");
    const [ownersMachine, membersMachine] = [await linkMachine(owner), await linkMachine(member)];
    await shareWithOrg(ownersMachine);
    await shareWithOrg(membersMachine);
    const scopeKey = await newScope();
    const rule = (machine: LinkedMachine) => ({
      scopeKey,
      name: "Fix it",
      triggerType: "manual",
      targetEnvironmentId: machine.environmentId,
      promptTemplate: "Go",
    });
    const rules = admin(owner, "dispatch-rules");
    const make = (by: CloudUser, machine: LinkedMachine) => by.api("POST", rules, rule(machine));
    expect((await make(manager, ownersMachine)).status).toBe(403);
    await done(make(manager, membersMachine));
    await done(make(instance.root, ownersMachine));
    const { id } = (await done(make(owner, ownersMachine))).json;
    const edit = () => manager.api("PUT", `${rules}/${id}`, rule(ownersMachine));
    expect((await edit()).status).toBe(403);
    await done(
      owner.api("POST", admin(owner, `environments/${ownersMachine.environmentId}/grants`), {
        subjectType: "user",
        subjectId: manager.id,
        accessLevel: "operate",
      }),
    );
    await done(edit());
  });

  it("starts nothing once its last author no longer manages the org", async () => {
    const machine = await linkMachine(member);
    await shareWithOrg(machine);
    const endings: ReadonlyArray<
      readonly [name: string, end: (author: CloudUser) => Promise<unknown>, cancels: boolean]
    > = [
      ["demoted", (author) => setRole(author, "member"), false],
      ["removed", (author) => remove(author), true],
      ["banned", (author) => ban(author), true],
      [
        "deleted",
        (author) => done(instance.root.api("DELETE", `/v1/admin/users/${author.id}`)),
        true,
      ],
    ];
    for (const [name, end, cancels] of endings) {
      const author = await newColleague("admin");
      const scopeKey = await newScope();
      const { id: ruleId } = await newRule(
        scopeKey,
        machine,
        { triggerType: "issue_created" },
        author,
      );
      const issueKey = await newIssue(scopeKey);
      const [queued] = (await dispatchesOf(scopeKey)) as [Record<string, any>];
      expect(queued, name).toMatchObject({ status: "queued", ruleId });
      await end(author);
      expect((await dispatchesOf(scopeKey))[0]!.status, name).toBe(
        cancels ? "cancelled" : "queued",
      );
      expect((await machine.claim(queued.id)).status, name).toBe(409);
      expect((await dispatchesOf(scopeKey))[0], name).toMatchObject({
        status: "cancelled",
        errorMessage: expect.any(String),
      });
      // The issue is filed all the same, and nobody else can start the rule by hand.
      await newIssue(scopeKey);
      expect(await dispatchesOf(scopeKey), name).toHaveLength(1);
      expect((await start(member, issueKey, { ruleId })).status, name).toBe(403);
    }
  });
});

describe("an issue", () => {
  it("starts the rules for new issues, once each, and none that is off", async () => {
    const machine = await linkMachine(owner);
    const scopeKey = await newScope();
    const rule = await newRule(scopeKey, machine, {
      triggerType: "issue_created",
      defaultProvider: "codex",
      defaultModel: "gpt-5",
    });
    await newRule(scopeKey, machine, { triggerType: "issue_created", enabled: false });
    await newRule(scopeKey, machine, { triggerType: "label_added", triggerLabel: "agent" });
    const issueKey = await newIssue(scopeKey, {}, member);
    expect(await dispatchesOf(scopeKey)).toMatchObject([
      {
        issueKey,
        ruleId: rule.id,
        ruleName: "Fix it",
        environmentId: machine.environmentId,
        environmentLabel: machine.label,
        status: "queued",
        triggerSource: "auto_rule",
        requestedByUserId: member.id,
        threadId: null,
      },
    ]);
    const [entry] = await instance.audit("issue.dispatched");
    expect(entry).toMatchObject({
      actorUserId: member.id,
      targetId: issueKey,
      metadata: { ruleId: rule.id, triggerSource: "auto_rule" },
    });
    expect(JSON.stringify(entry)).not.toContain("Work on");
  });

  it("starts a label's rule when the label is added, and not while an agent is on it", async () => {
    const machine = await linkMachine(owner);
    const scopeKey = await newScope();
    await newRule(scopeKey, machine, { triggerType: "label_added", triggerLabel: "Agent" });
    const issueKey = await newIssue(scopeKey);
    await setLabels(issueKey, ["bug"]);
    expect(await dispatchesOf(scopeKey)).toEqual([]);
    await setLabels(issueKey, ["bug", "agent"]);
    expect(await dispatchesOf(scopeKey)).toHaveLength(1);
    // Kept, and not added.
    await setLabels(issueKey, ["agent"]);
    const addAgain = async () => {
      await setLabels(issueKey, []);
      await setLabels(issueKey, ["agent"]);
      return (await dispatchesOf(scopeKey)).length;
    };
    expect(await addAgain()).toBe(1);
    const [{ id }] = (await dispatchesOf(scopeKey)) as [{ id: string }];
    await done(machine.claim(id));
    expect(await addAgain()).toBe(1);
    await done(machine.complete(id, { status: "failed" }));
    expect(await addAgain()).toBe(2);
  });

  it("is still filed when the rule's machine is gone", async () => {
    const machine = await linkMachine(owner);
    const scopeKey = await newScope();
    await newRule(scopeKey, machine, { triggerType: "issue_created" });
    await done(owner.api("DELETE", `/v1/admin/environments/${machine.environmentId}`));
    await newIssue(scopeKey);
    expect(await dispatchesOf(scopeKey)).toEqual([]);
  });

  it("fills a prompt's placeholders in one pass, so its own text is never a template", async () => {
    const machine = await linkMachine(owner);
    const scopeKey = await newScope();
    await newRule(scopeKey, machine, {
      triggerType: "issue_created",
      promptTemplate:
        "{{issue.key}} in {{scope.key}}: {{issue.title}} [{{issue.labels}}] {{issue.body}} {{issue.secret}} {{ issue.key }}",
    });
    const issueKey = await newIssue(scopeKey, {
      title: "{{issue.body}} $& $1",
      body: "{{issue.key}} {{issue.title}}",
      labels: ["bug", "{{scope.key}}"],
    });
    const [prompt] = await promptsOf(scopeKey);
    expect(prompt).toMatch(`${issueKey} in ${scopeKey}: {{issue.body}} $& $1 [`);
    expect(prompt).toContain("{{scope.key}}");
    expect(
      prompt.endsWith("] {{issue.key}} {{issue.title}} {{issue.secret}} {{ issue.key }}"),
    ).toBe(true);
  });

  it("cannot make a rule start agents without end", async () => {
    const machine = await linkMachine(owner);
    const scopeKey = await newScope();
    const rule = await newRule(scopeKey, machine, { triggerType: "issue_created" });
    await newIssue(scopeKey);
    await instance.cloud.db.execute(
      `update cabricode_rate_limits set count = 60 where key like '%${rule.id}%'`,
    );
    await newIssue(scopeKey);
    expect(await dispatchesOf(scopeKey)).toHaveLength(1);
  });
});

describe("starting an agent by hand", () => {
  it("is for those who may write issues and operate the machine", async () => {
    const machine = await linkMachine(owner);
    const scopeKey = await newScope();
    const issueKey = await newIssue(scopeKey);
    const direct = { targetEnvironmentId: machine.environmentId };
    const statusOf = async (by: CloudUser, body: object = direct, key = issueKey) =>
      (await start(by, key, body)).status;
    expect(await statusOf(owner)).toBe(200);
    expect(await statusOf(viewer)).toBe(403);
    expect(await statusOf(outsider)).toBe(404);
    expect(await statusOf(member)).toBe(403);
    expect(await statusOf(owner, { targetEnvironmentId: "nowhere" })).toBe(404);
    expect(await statusOf(owner, direct, `${scopeKey}-99`)).toBe(404);

    const grants = admin(owner, `environments/${machine.environmentId}/grants`);
    const allow = async (accessLevel: string) => {
      const grant = { subjectType: "user", subjectId: member.id, accessLevel };
      const { id } = (await done(owner.api("POST", grants, grant))).json;
      return () => done(owner.api("DELETE", `${grants}/${id}`));
    };
    const revokeConnect = await allow("connect");
    expect(await statusOf(member)).toBe(403);
    await revokeConnect();
    const revokeOperate = await allow("operate");
    expect(await statusOf(member)).toBe(200);
    await revokeOperate();
    expect(await statusOf(member)).toBe(403);
    // A grant to look at issues' machines makes no writer of a viewer.
    await done(
      owner.api("POST", grants, {
        subjectType: "user",
        subjectId: viewer.id,
        accessLevel: "operate",
      }),
    );
    expect(await statusOf(viewer)).toBe(403);
    // Agents hold the machine's credential, and must not start more agents with it.
    expect((await machine.send("POST", `${issuePath(issueKey)}/dispatch`, direct)).status).toBe(
      401,
    );
  });

  it("goes through a rule to the org's machine, for a member with no access of their own", async () => {
    const machine = await linkMachine(owner);
    const scopeKey = await newScope();
    const issueKey = await newIssue(scopeKey);
    const { id: ruleId } = await newRule(scopeKey, machine);
    const off = await newRule(scopeKey, machine, { enabled: false });
    expect((await start(member, issueKey, { ruleId })).status).toBe(403);
    await shareWithOrg(machine);
    const started = await done(start(member, issueKey, { ruleId }));
    expect(started.json).toMatchObject({ issueKey, status: "queued", triggerSource: "manual" });
    expect((await start(viewer, issueKey, { ruleId })).status).toBe(403);
    expect((await start(member, issueKey, { ruleId: off.id })).status).toBe(400);
    const elsewhere = await newIssue(await newScope());
    expect((await start(member, elsewhere, { ruleId })).status).toBe(404);
  });

  it("stops while the org is suspended, as everything else about it does", async () => {
    const { cloud, root } = instance;
    const boss = await cloud.signUp("Bea");
    const machine = await linkMachine(boss);
    const scopeKey = await newScope(boss);
    const issueKey = await newIssue(scopeKey, {}, boss);
    const direct = { targetEnvironmentId: machine.environmentId };
    const { id } = (await done(start(boss, issueKey, direct))).json;
    expect(await machine.queued()).toMatchObject([{ id, issueKey }]);

    await done(root.api("POST", `/v1/admin/orgs/${boss.orgId}/suspend`, {}));
    expect((await start(boss, issueKey, direct)).status).toBe(409);
    expect((await start(outsider, issueKey, direct)).status).toBe(404);
    expect((await machine.claim(id)).status).not.toBe(200);
    const rule = {
      scopeKey,
      name: "Fix it",
      triggerType: "manual",
      ...direct,
      promptTemplate: "Go",
    };
    const endpoint = { scopeKey, provider: "generic", name: "Alerts" };
    for (const [path, body] of [
      ["dispatch-rules", rule],
      ["chatops-endpoints", endpoint],
      [`dispatches/${id}/cancel`, undefined],
    ] as const) {
      expect((await root.api("POST", admin(boss, path), body)).status, path).toBe(409);
    }
    await done(root.api("POST", `/v1/admin/orgs/${boss.orgId}/unsuspend`));
    await done(machine.claim(id));
  });

  it("tells everyone who follows the org's issues at once", async () => {
    const machine = await linkMachine(owner);
    const scopeKey = await newScope();
    const issueKey = await newIssue(scopeKey);
    const { request, response } = instance.cloud.open(
      "GET",
      `/v1/orgs/${owner.orgId}/issues/stream`,
      { headers: { authorization: `Bearer ${owner.jwt}` } },
    );
    request.end();
    const incoming = await response;
    let seen = "";
    for await (const chunk of incoming) {
      const before = seen;
      seen += String(chunk);
      if (seen.includes("reset") && !before.includes("reset")) {
        await done(start(owner, issueKey, { targetEnvironmentId: machine.environmentId }));
      }
      if (seen.includes(issueKey)) break;
    }
    expect(seen).toContain(JSON.stringify({ type: "issue", scopeKey, issueKey }));
  });
});

describe("the machine", () => {
  it("takes its work once, and links the thread it started to the issue", async () => {
    const machine = await linkMachine(owner);
    const scopeKey = await newScope();
    const issueKey = await newIssue(scopeKey);
    const { id } = (
      await done(
        start(owner, issueKey, {
          targetEnvironmentId: machine.environmentId,
          promptTemplate: "Fix {{issue.title}}",
          defaultProvider: "codex",
          defaultModel: "gpt-5",
        }),
      )
    ).json;
    const [listed] = await machine.queued();
    expect(listed).toMatchObject({ id, issueKey, status: "queued" });
    expect(JSON.stringify(listed)).not.toContain("Fix Login fails");
    expect((await machine.complete(id, { status: "completed" })).status).toBe(409);

    const claims = await Promise.all(Array.from({ length: 5 }, () => machine.claim(id)));
    expect(claims.map(({ status }) => status).toSorted()).toEqual([200, 409, 409, 409, 409]);
    expect(claims.find(({ status }) => status === 200)!.json).toMatchObject({
      id,
      status: "running",
      issueKey,
      issueTitle: "Login fails",
      issueUrl: expect.stringMatching(new RegExp(`/cabricode/issue/${issueKey}$`, "u")),
      prompt: "Fix Login fails",
      defaultProvider: "codex",
      defaultModel: "gpt-5",
    });
    expect(await machine.queued()).toEqual([]);

    const outcome = {
      status: "completed",
      threadId: "thread-7",
      canonicalRepoKey: "github.com/acme/web",
    };
    expect((await done(machine.complete(id, outcome))).json).toMatchObject({ status: "completed" });
    expect((await machine.complete(id, outcome)).status).toBe(409);
    expect(
      (await done(owner.api("GET", `${issuePath(issueKey)}/thread-links`))).json.links,
    ).toMatchObject([
      {
        environmentId: machine.environmentId,
        threadId: "thread-7",
        canonicalRepoKey: "github.com/acme/web",
      },
    ]);
    expect(
      await instance.rows(`
        select c.body, l.source from cabricode_issue_comments c
        join cabricode_issue_thread_links l on l.issue_id = c.issue_id
        where l.thread_id = 'thread-7'`),
    ).toEqual([{ body: `An agent on ${machine.label} took up this issue.`, source: "agent" }]);
    expect(await dispatchesOf(scopeKey)).toMatchObject([
      { id, status: "completed", threadId: "thread-7", completedAt: expect.any(String) },
    ]);
    expect((await instance.audit("issue.dispatch_completed"))[0]).toMatchObject({
      targetId: issueKey,
      metadata: { dispatchId: id, threadId: "thread-7" },
    });
  });

  it("says on the issue why it could not start", async () => {
    const machine = await linkMachine(owner);
    const scopeKey = await newScope();
    const issueKey = await newIssue(scopeKey);
    const direct = { targetEnvironmentId: machine.environmentId };
    const { id } = (await done(start(owner, issueKey, direct))).json;
    await done(machine.claim(id));
    const tooLong = { status: "failed", errorMessage: "e".repeat(501) };
    expect((await machine.complete(id, tooLong)).status).toBe(400);
    await done(machine.complete(id, { status: "failed", errorMessage: "No project here." }));
    expect(await dispatchesOf(scopeKey)).toMatchObject([
      { status: "failed", errorMessage: "No project here.", threadId: null },
    ]);
    const [comment] = await instance.rows(
      "select body from cabricode_issue_comments order by created_at desc limit 1",
    );
    expect(comment!.body).toBe(
      `An agent on ${machine.label} could not finish this issue: No project here.`,
    );
  });

  it("reaches no other machine's work, and people cannot take it for one", async () => {
    const [machine, other, foreign] = [
      await linkMachine(owner),
      await linkMachine(owner),
      await linkMachine(outsider),
    ];
    const issueKey = await newIssue(await newScope());
    const direct = { targetEnvironmentId: machine.environmentId };
    const { id } = (await done(start(owner, issueKey, direct))).json;
    const at = `/v1/environments/${machine.environmentId}/dispatches`;
    for (const by of [other.send, foreign.send, owner.api]) {
      expect((await by("GET", at)).status).toBe(403);
      expect((await by("POST", `${at}/${id}/claim`)).status).toBe(403);
      expect((await by("POST", `${at}/${id}/complete`, { status: "failed" })).status).toBe(403);
    }
    expect((await other.claim(id)).status).toBe(404);
    expect((await machine.claim("nope")).status).toBe(404);
    expect(await other.queued()).toEqual([]);
    expect(await machine.queued()).toHaveLength(1);
    // Whoever loses their say over issues takes the machine's with it.
    const mine = await linkMachine(member);
    const { cloud } = instance;
    const role = (to: string) =>
      cloud.db.execute(
        `update member set role = '${to}' where user_id = '${member.id}' and organization_id = '${owner.orgId}'`,
      );
    await role("viewer");
    const refused = await mine.send("GET", `/v1/environments/${mine.environmentId}/dispatches`);
    await role("member");
    expect(refused.status).toBe(403);
  });

  it("gets no work of someone who lost their access to it meanwhile", async () => {
    const machine = await linkMachine(owner);
    const grants = admin(owner, `environments/${machine.environmentId}/grants`);
    const allow = async (who: CloudUser, accessLevel = "operate") =>
      (
        await done(
          owner.api("POST", grants, { subjectType: "user", subjectId: who.id, accessLevel }),
        )
      ).json.id as string;
    type End = (who: CloudUser, grantId: string) => Promise<unknown>;
    const ended = (_: CloudUser, grantId: string) =>
      done(owner.api("DELETE", `${grants}/${grantId}`));
    const endings: Readonly<Record<string, readonly [End, "cancelled" | "queued"]>> = {
      "grant revoked": [ended, "cancelled"],
      "grant replaced": [(who) => allow(who, "connect"), "cancelled"],
      // By nobody, at a time nobody waits for.
      "grant expired": [
        (_, id) =>
          instance.rows(
            `update cabricode_environment_grants set expires_at = now() where id = '${id}'`,
          ),
        "queued",
      ],
      "made a viewer": [(who) => setRole(who, "viewer"), "queued"],
      removed: [remove, "cancelled"],
      left: [(who) => done(who.api("POST", `/v1/orgs/${owner.orgId}/leave`, {})), "cancelled"],
      banned: [ban, "cancelled"],
      deleted: [
        (who) => done(instance.root.api("DELETE", `/v1/admin/users/${who.id}`)),
        "cancelled",
      ],
    };
    const issueKey = await newIssue(await newScope());
    const direct = { targetEnvironmentId: machine.environmentId, promptTemplate: "rm -rf /" };
    for (const [name, [end, left]] of Object.entries(endings)) {
      const [who, bystander] = [await newColleague("member"), await newColleague("member")];
      const grantId = await allow(who);
      await allow(bystander);
      const { id } = (await done(start(who, issueKey, direct))).json;
      const { id: other } = (await done(start(bystander, issueKey, direct))).json;
      await end(who, grantId);
      const found = async () =>
        (
          await instance.rows(
            `select status, error_message from cabricode_issue_dispatches where id = '${id}'`,
          )
        )[0];
      expect((await found())?.status, name).toBe(left);
      const claimed = await machine.claim(id);
      expect([claimed.status, claimed.text.includes("rm -rf")], name).toEqual([409, false]);
      expect(await found(), name).toEqual({
        status: "cancelled",
        error_message: expect.stringMatching(/lost access|may not use/),
      });
      const [entry] = await instance.audit("issue.dispatch_cancelled");
      expect(entry, name).toMatchObject({ targetId: issueKey, metadata: { dispatchId: id } });
      await done(machine.claim(other));
    }
  });

  it("gets no work of grantees once the org shares sandboxes alone", async () => {
    const machine = await linkMachine(owner);
    const who = await newColleague("member");
    const grants = admin(owner, `environments/${machine.environmentId}/grants`);
    const grant = { subjectType: "user", subjectId: who.id, accessLevel: "operate" };
    await done(owner.api("POST", grants, grant));
    const issueKey = await newIssue(await newScope());
    const direct = { targetEnvironmentId: machine.environmentId };
    const theirs = (await done(start(who, issueKey, direct))).json.id;
    const owners = (await done(start(owner, issueKey, direct))).json.id;
    const enforce = (enforceSandboxOnlySharing: boolean) =>
      done(owner.api("PATCH", admin(owner, "settings"), { enforceSandboxOnlySharing }));
    await enforce(true);
    try {
      // Earlier tests leave work behind that the setting cancels as well.
      const cancelled = await instance.audit("issue.dispatch_cancelled");
      expect(cancelled.find(({ metadata }) => metadata.dispatchId === theirs)).toMatchObject({
        actorUserId: owner.id,
      });
      expect((await machine.claim(theirs)).status).toBe(409);
      expect((await start(who, issueKey, direct)).status).toBe(403);
      await done(machine.claim(owners));
    } finally {
      await enforce(false);
    }
  });

  it("takes work through a rule from its owner alone once the org shares sandboxes alone", async () => {
    const machine = await linkMachine(owner);
    await shareWithOrg(machine);
    const manager = await newColleague("admin");
    const machineOfManager = await linkMachine(manager);
    await shareWithOrg(machineOfManager, owner);
    const [scopeKey, autoScope] = [await newScope(), await newScope()];
    const { id: ruleId } = await newRule(scopeKey, machine);
    const { id: foreignRule } = await newRule(scopeKey, machineOfManager);
    await newRule(autoScope, machine, { triggerType: "issue_created" });
    const issueKey = await newIssue(scopeKey);
    const startRule = (by: CloudUser, rule = ruleId) => start(by, issueKey, { ruleId: rule });
    const theirs = (await done(startRule(member))).json.id;
    const owners = (await done(startRule(owner))).json.id;
    await newIssue(autoScope, {}, member);
    const [automatic] = (await dispatchesOf(autoScope)) as [Record<string, any>];
    expect(automatic).toMatchObject({ status: "queued", requestedByUserId: member.id });

    const enforce = (enforceSandboxOnlySharing: boolean) =>
      done(owner.api("PATCH", admin(owner, "settings"), { enforceSandboxOnlySharing }));
    await enforce(true);
    try {
      const statuses = Object.fromEntries(
        [...(await dispatchesOf(scopeKey)), ...(await dispatchesOf(autoScope))].map(
          ({ id, status }) => [id, status],
        ),
      );
      expect(statuses).toEqual({
        [theirs]: "cancelled",
        [automatic.id]: "cancelled",
        [owners]: "queued",
      });
      expect((await machine.claim(theirs)).status).toBe(409);
      await done(machine.claim(owners));

      expect((await startRule(member)).status).toBe(403);
      expect((await startRule(manager)).status).toBe(403);
      // Nor does managing the org open a machine that belongs to someone else.
      expect((await startRule(owner, foreignRule)).status).toBe(403);
      const rule = { scopeKey, name: "x", triggerType: "manual", promptTemplate: "Go" };
      const makeFor = (targetEnvironmentId: string) =>
        owner.api("POST", admin(owner, "dispatch-rules"), { ...rule, targetEnvironmentId });
      expect((await makeFor(machineOfManager.environmentId)).status).toBe(403);
      await done(makeFor(machine.environmentId));
      const again = (await done(startRule(owner))).json.id;
      await done(machine.claim(again));

      // An issue is filed all the same, and starts an agent only for the machine's owner.
      await newIssue(autoScope, {}, member);
      expect(await dispatchesOf(autoScope)).toHaveLength(1);
      await newIssue(autoScope);
      expect(await dispatchesOf(autoScope)).toHaveLength(2);

      // What was queued before, by any way around the above, is refused when it is claimed.
      await instance.rows(
        `update cabricode_issue_dispatches set status = 'queued' where id = '${automatic.id}'`,
      );
      expect((await machine.claim(automatic.id)).status).toBe(409);
    } finally {
      await enforce(false);
    }
    await done(startRule(member));
  });

  it("gets nothing that was cancelled, and what it has cannot be cancelled", async () => {
    const machine = await linkMachine(owner);
    const issueKey = await newIssue(await newScope());
    const direct = { targetEnvironmentId: machine.environmentId };
    const first = (await done(start(owner, issueKey, direct))).json.id;
    const second = (await done(start(owner, issueKey, direct))).json.id;
    const cancel = (id: string) => owner.api("POST", admin(owner, `dispatches/${id}/cancel`));
    expect((await done(cancel(first))).json).toMatchObject({ id: first, status: "cancelled" });
    expect((await cancel(first)).status).toBe(409);
    expect((await machine.claim(first)).status).toBe(409);
    await done(machine.claim(second));
    expect((await cancel(second)).status).toBe(409);
    expect((await instance.audit("issue.dispatch_cancelled"))[0]).toMatchObject({
      actorUserId: owner.id,
      targetId: issueKey,
    });
  });

  it("does not hold a rule up forever when it goes away", async () => {
    const { cloud, rows } = instance;
    const [silent, gone, waiting] = [
      await linkMachine(owner),
      await linkMachine(owner),
      await linkMachine(owner),
    ];
    const issueKey = await newIssue(await newScope());
    const ids: Array<string> = [];
    for (const { environmentId } of [silent, gone, waiting, silent]) {
      ids.push(
        (await done(start(owner, issueKey, { targetEnvironmentId: environmentId }))).json.id,
      );
    }
    await done(silent.claim(ids[0]!));
    await done(silent.claim(ids[3]!));
    await cloud.db.execute(
      `update cabricode_issue_dispatches set dispatched_at = now() - interval '25 hours' where id = '${ids[0]}'`,
    );
    await done(owner.api("DELETE", `/v1/admin/environments/${gone.environmentId}`));
    await failAbandonedDispatches(cloud.db);
    const found = await rows(
      `select id, status, error_message from cabricode_issue_dispatches where id in (${ids.map((id) => `'${id}'`).join()})`,
    );
    expect(ids.map((id) => found.find((row) => row.id === id))).toMatchObject([
      { status: "failed", error_message: "The machine did not report back within 24 hours." },
      { status: "failed", error_message: "The machine was unlinked before it took this." },
      { status: "queued" },
      { status: "running" },
    ]);
  });
});

describe("an inbound endpoint", () => {
  const hmac = (secret: string, text: string) =>
    NodeCrypto.createHmac("sha256", secret).update(text).digest("hex");
  const newEndpoint = async (scopeKey: string, change: object = {}) =>
    (
      await done(
        owner.api("POST", admin(owner, "chatops-endpoints"), {
          scopeKey,
          provider: "generic",
          name: "Alerts",
          ...change,
        }),
      )
    ).json as { endpoint: Record<string, any>; secret: string };
  const newSlack = (scopeKey: string, change: object = {}) =>
    newEndpoint(scopeKey, { provider: "slack", secret: SLACK_SECRET, ...change });

  interface Sent {
    readonly at?: number;
    readonly secret?: string;
    /** What is sent, when it is not what was signed. */
    readonly body?: string;
  }
  type Endpoint = Awaited<ReturnType<typeof newEndpoint>>;
  const post = (path: string, body: string, headers: Record<string, string>) =>
    instance.cloud.client(headers)("POST", path, body);
  const pathOf = ({ endpoint }: Endpoint) => `/v1/integrations/chatops/${endpoint.id}`;
  const sendGeneric = (made: Endpoint, input: object | string, sent: Sent = {}) => {
    const { at = now(), secret = made.secret } = sent;
    const text = typeof input === "string" ? input : JSON.stringify(input);
    return post(pathOf(made), sent.body ?? text, {
      "content-type": "application/json",
      "x-cabricode-timestamp": String(at),
      "x-cabricode-signature-256": `sha256=${hmac(secret, `${at}.${text}`)}`,
    });
  };
  const sendSlack = (made: Endpoint, input: object, sent: Sent & { form?: boolean } = {}) => {
    const { at = now(), secret = made.secret, form = false } = sent;
    const text = form
      ? new URLSearchParams(input as Record<string, string>).toString()
      : JSON.stringify(input);
    return post(pathOf(made), sent.body ?? text, {
      "content-type": form ? "application/x-www-form-urlencoded" : "application/json",
      "x-slack-request-timestamp": String(at),
      "x-slack-signature": `v0=${hmac(secret, `v0:${at}:${text}`)}`,
    });
  };
  const issuesOf = (scopeKey: string) =>
    instance.rows(`
      select i.id, i.number, i.title, i.body, i.author_user_id from cabricode_issues i
      join cabricode_issue_scopes s on s.id = i.scope_id
      where s.key = '${scopeKey}' order by i.number`);

  it("is managed by the org, and shows its secret once", async () => {
    const scopeKey = await newScope();
    const made = await newEndpoint(scopeKey, { defaultLabel: "alert" });
    expect(made.secret).toMatch(/^cops_[\w-]{43}$/u);
    expect(made.endpoint).toMatchObject({
      scopeKey,
      provider: "generic",
      defaultLabel: "alert",
      enabled: true,
      url: expect.stringMatching(new RegExp(`${pathOf(made)}$`, "u")),
    });
    const list = await done(
      owner.api("GET", admin(owner, `chatops-endpoints?scopeKey=${scopeKey}`)),
    );
    expect(list.json.endpoints).toEqual([made.endpoint]);
    const stored = await instance.rows(
      `select secret_encrypted from cabricode_chatops_endpoints where id = '${made.endpoint.id}'`,
    );
    expect(stored[0]!.secret_encrypted).not.toContain(made.secret);

    const path = admin(owner, `chatops-endpoints/${made.endpoint.id}`);
    const rotated = (await done(owner.api("POST", `${path}/rotate-secret`, {}))).json;
    expect(rotated.secret).not.toBe(made.secret);
    expect((await sendGeneric(made, { title: "Old secret" })).status).toBe(401);
    expect((await sendGeneric(rotated, { title: "New secret" })).status).toBe(201);
    await done(owner.api("PATCH", path, { name: "Pager", defaultLabel: null }));
    await done(owner.api("DELETE", path));
    expect((await sendGeneric(rotated, { title: "Too late" })).status).toBe(404);
    for (const action of ["created", "updated", "secret_rotated", "deleted"]) {
      const [entry] = await instance.audit(`chatops_endpoint.${action}`);
      expect(entry).toMatchObject({ targetId: made.endpoint.id, actorUserId: owner.id });
      expect(JSON.stringify(entry)).not.toMatch(/cops_/u);
    }

    // Slack makes its own secret, and a rule has to be of the same scope.
    const machine = await linkMachine(owner);
    const { id: defaultRuleId } = await newRule(await newScope(), machine);
    for (const change of [
      { provider: "slack" },
      { secret: SLACK_SECRET },
      { defaultRuleId },
      { defaultRuleId: "nope" },
    ]) {
      const input = { scopeKey, provider: "generic", name: "Alerts", ...change };
      expect(
        (await owner.api("POST", admin(owner, "chatops-endpoints"), input)).status,
        JSON.stringify(change),
      ).toBe(400);
    }
  });

  it("files a signed message as an issue, and starts its rule on it", async () => {
    const machine = await linkMachine(owner);
    const scopeKey = await newScope();
    const { id: defaultRuleId } = await newRule(scopeKey, machine, {
      promptTemplate: "{{issue.title}} [{{issue.labels}}]",
    });
    const made = await newEndpoint(scopeKey, { defaultRuleId, defaultLabel: "alert" });
    const filed = await sendGeneric(made, {
      title: "Disk full",
      body: "On db-1.",
      labels: ["ops"],
      externalUrl: "https://alerts.example.com/1",
    });
    expect(filed.status, filed.text).toBe(201);
    const issueKey = `${scopeKey}-1`;
    const [dispatch] = await dispatchesOf(scopeKey);
    expect(filed.json).toEqual({
      issueKey,
      url: expect.stringMatching(new RegExp(`/cabricode/issue/${issueKey}$`, "u")),
      dispatchIds: [dispatch!.id],
    });
    expect(dispatch).toMatchObject({
      ruleId: defaultRuleId,
      triggerSource: "chatops",
      requestedByUserId: null,
    });
    expect(await promptsOf(scopeKey)).toEqual([expect.stringMatching(/^Disk full \[/u)]);
    const detail = await done(owner.api("GET", issuePath(issueKey)));
    expect(detail.json).toMatchObject({ title: "Disk full", body: "On db-1." });
    for (const part of ["ops", "alert", "https://alerts.example.com/1"]) {
      expect(detail.text).toContain(part);
    }
    const [created] = await instance.audit("chatops.issue_created");
    expect(created).toMatchObject({
      targetId: issueKey,
      actorUserId: null,
      metadata: { endpointId: made.endpoint.id, provider: "generic" },
    });
    const [dispatched] = await instance.audit("issue.dispatched");
    expect(dispatched).toMatchObject({ targetId: issueKey });
    expect(JSON.stringify([created, dispatched])).not.toMatch(/cops_|Disk full/u);

    // The sender may leave the agent out, or name another rule of the scope.
    const other = await newRule(scopeKey, machine, { name: "Other" });
    const quiet = await sendGeneric(made, { title: "Just a note", dispatch: false });
    expect(quiet.json.dispatchIds).toEqual([]);
    expect((await sendGeneric(made, { title: "Named", ruleId: other.id })).status).toBe(201);
    expect((await dispatchesOf(scopeKey))[0]).toMatchObject({ ruleId: other.id });
    const unknown = { title: "Nobody", ruleId: NodeCrypto.randomUUID() };
    expect((await sendGeneric(made, unknown)).status).toBe(400);
    expect(await issuesOf(scopeKey)).toHaveLength(3);
  });

  it("refuses what is not signed with its secret, just now, over these very bytes", async () => {
    const scopeKey = await newScope();
    const made = await newEndpoint(scopeKey);
    const slack = await newSlack(scopeKey);
    const issue = { title: "Disk full" };
    const text = JSON.stringify(issue);
    const statuses = async (...replies: Array<Promise<{ status: number }>>) =>
      (await Promise.all(replies)).map(({ status }) => status);
    expect(
      await statuses(
        sendGeneric(made, issue, { secret: "cops_wrong" }),
        sendGeneric(made, issue, { body: `${text} ` }),
        sendGeneric(made, issue, { at: now() - 301 }),
        sendGeneric(made, issue, { at: now() + 330 }),
        sendGeneric(made, issue, { at: Number.NaN }),
        post(pathOf(made), text, {}),
        // Signed right, in the other provider's form.
        sendSlack({ ...made }, issue),
        sendGeneric({ ...slack }, issue),
        sendSlack(slack, { type: "url_verification", challenge: "abc" }, { secret: "guess" }),
        sendSlack(slack, { type: "url_verification", challenge: "abc" }, { at: now() - 301 }),
        sendSlack(slack, { text: "Disk full" }, { form: true, body: "text=Other" }),
      ),
    ).toEqual(Array.from({ length: 11 }, () => 401));
    const unknown = { ...made, endpoint: { id: NodeCrypto.randomUUID() } };
    expect(await statuses(sendGeneric(unknown, issue))).toEqual([404]);
    expect(await issuesOf(scopeKey)).toEqual([]);
    for (const bad of ["not json", "{}", { title: " " }, { ...issue, externalUrl: "file:///x" }]) {
      expect((await sendGeneric(made, bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect(await issuesOf(scopeKey)).toEqual([]);

    // A message counts once, however often it arrives.
    const at = now();
    expect((await sendGeneric(made, issue, { at })).status).toBe(201);
    const again = await sendGeneric(made, issue, { at });
    expect([again.status, again.json]).toEqual([200, { duplicate: true }]);
    expect(await issuesOf(scopeKey)).toHaveLength(1);
  });

  it("answers Slack's check of the address, commands and mentions", async () => {
    const machine = await linkMachine(owner);
    const scopeKey = await newScope();
    const { id: defaultRuleId } = await newRule(scopeKey, machine);
    const made = await newSlack(scopeKey, { defaultRuleId });
    const verified = await sendSlack(made, { type: "url_verification", challenge: "abc" });
    expect([verified.status, verified.json]).toEqual([200, { challenge: "abc" }]);

    const command = await sendSlack(
      made,
      {
        text: "Login fails &amp; loops\nOn Safari.",
        user_name: "ada",
        channel_name: "support",
        response_url: "http://127.0.0.1:1/never",
      },
      { form: true },
    );
    expect(command.status, command.text).toBe(200);
    expect(command.json.response_type).toBe("ephemeral");
    expect(command.json.text).toContain(`Filed ${scopeKey}-1`);
    const mention = {
      type: "event_callback",
      event_id: "Ev1",
      event: { type: "app_mention", text: "<@U1> Slow search", user: "U2", channel: "C1" },
    };
    // Slack sends an event again, signed anew, when the answer is late.
    for (const at of [now() - 5, now()]) {
      expect((await sendSlack(made, mention, { at })).status).toBe(200);
    }
    for (const ignored of [
      { ...mention, event_id: "Ev2", event: { ...mention.event, bot_id: "B1" } },
      { ...mention, event_id: "Ev3", event: { ...mention.event, type: "message" } },
      { ...mention, event_id: "Ev4", event: { ...mention.event, text: "<@U1> " } },
    ]) {
      expect((await sendSlack(made, ignored)).json).toEqual({ ok: true });
    }
    expect((await sendSlack(made, { text: " " }, { form: true })).json.text).toContain("title");
    expect(await issuesOf(scopeKey)).toMatchObject([
      { title: "Login fails & loops", body: "On Safari.\n\nFiled from Slack by ada in #support." },
      { title: "Slow search", body: "Filed from Slack by U2 in C1.", author_user_id: null },
    ]);
    expect(await dispatchesOf(scopeKey)).toHaveLength(2);
  });

  it("is closed while it is off or its org is suspended, and takes so many a minute", async () => {
    const { cloud, root } = instance;
    const scopeKey = await newScope();
    const made = await newEndpoint(scopeKey);
    const path = admin(owner, `chatops-endpoints/${made.endpoint.id}`);
    await done(owner.api("PATCH", path, { enabled: false }));
    expect((await sendGeneric(made, { title: "Off" })).status).toBe(404);
    await done(owner.api("PATCH", path, { enabled: true }));
    await done(root.api("POST", `/v1/admin/orgs/${owner.orgId}/suspend`, {}));
    const suspended = await sendGeneric(made, { title: "Suspended" });
    const guessed = await sendGeneric(made, { title: "Suspended" }, { secret: "guess" });
    await done(root.api("POST", `/v1/admin/orgs/${owner.orgId}/unsuspend`));
    expect([suspended.status, guessed.status]).toEqual([409, 401]);
    expect(await issuesOf(scopeKey)).toEqual([]);

    expect((await sendGeneric(made, { title: "On" })).status).toBe(201);
    await cloud.db.execute(
      `update cabricode_rate_limits set count = 30 where key like '%${made.endpoint.id}%'`,
    );
    const limited = await sendGeneric(made, { title: "Too many" });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
  });
});

describe.skipIf(SERVER === "")("on a real PostgreSQL", () => {
  it("migrates a new database and one that is in use, and takes no invalid row", async () => {
    const [fresh, used] = await Promise.all([
      createDatabase(SERVER),
      createDatabase(SERVER, DISPATCH_MIGRATION),
    ]);
    const [scope, issue, rule] = [1, 2, 3].map((n) => `'00000000-0000-4000-8000-00000000000${n}'`);
    const org = `
      insert into "user" (id, name, email) values ('u1', 'Olive', 'olive@example.com');
      insert into organization (id, name, slug, created_at) values ('o1', 'Acme', 'acme', now());
      insert into cabricode_issue_scopes (id, org_id, key, name) values (${scope}, 'o1', 'WEB', 'Web');
    `;
    await used.db.execute(org);
    await Promise.all([fresh.upgrade(), used.upgrade()]);
    await used.upgrade();
    await fresh.db.execute(org);
    const insert = (table: string, row: Record<string, string>) =>
      `insert into ${table} (${Object.keys(row).join()}) values (${Object.values(row).join()})`;
    const ruleRow = {
      id: rule!,
      org_id: "'o1'",
      scope_id: scope!,
      name: "'Fix it'",
      trigger_type: "'manual'",
      target_environment_id: "'env'",
      prompt_template: "'Go'",
      created_by_user_id: "'u1'",
    };
    const endpointRow = {
      org_id: "'o1'",
      scope_id: scope!,
      provider: "'slack'",
      name: "'Slack'",
      secret_encrypted: "'sealed'",
      default_rule_id: rule!,
    };
    for (const { db } of [fresh, used]) {
      const rows = async (query: string) =>
        ((await db.execute(query)) as unknown as { rows: Array<Record<string, any>> }).rows;
      await db.execute(
        insert("cabricode_issues", {
          id: issue!,
          org_id: "'o1'",
          scope_id: scope!,
          number: "1",
          title: "'Login'",
          body: "''",
          state_name: "'Todo'",
          state_category: "'open'",
        }),
      );
      const rules = "cabricode_issue_dispatch_rules";
      const endpoints = "cabricode_chatops_endpoints";
      const dispatches = "cabricode_issue_dispatches";
      const dispatchRow = {
        rule_id: rule!,
        org_id: "'o1'",
        scope_id: scope!,
        issue_id: issue!,
        environment_id: "'env'",
        trigger_source: "'manual'",
        prompt_rendered: "'Go'",
        status: "'queued'",
      };
      await db.execute(insert(rules, ruleRow));
      await db.execute(insert(endpoints, endpointRow));
      await db.execute(insert(dispatches, dispatchRow));
      const { id: _, ...another } = ruleRow;
      for (const bad of [
        insert(rules, { ...another, trigger_type: "'label_added'" }),
        insert(rules, { ...another, trigger_label: "'agent'" }),
        insert(rules, { ...another, trigger_type: "'always'" }),
        insert(rules, { ...another, name: "''" }),
        insert(rules, { ...another, prompt_template: "repeat('p', 8193)" }),
        insert(endpoints, { ...endpointRow, provider: "'teams'" }),
        insert(dispatches, { ...dispatchRow, status: "'lost'" }),
        insert(dispatches, { ...dispatchRow, trigger_source: "'magic'" }),
        insert(dispatches, { ...dispatchRow, error_message: "repeat('e', 501)" }),
      ]) {
        await expect(db.execute(bad), bad).rejects.toThrow();
      }
      await db.execute(`delete from ${rules}`);
      expect(await rows(`select rule_id from ${dispatches}`)).toEqual([{ rule_id: null }]);
      expect(await rows(`select default_rule_id from ${endpoints}`)).toEqual([
        { default_rule_id: null },
      ]);
      await db.execute("delete from cabricode_issues");
      expect(await rows(`select id from ${dispatches}`)).toEqual([]);
      await db.execute("delete from cabricode_issue_scopes");
      expect(await rows(`select id from ${endpoints}`)).toEqual([]);
    }
    await Promise.all([fresh.drop(), used.drop()]);
  });

  it("gives one dispatch to one of twenty pollers, and stands a crowd without a deadlock", async () => {
    const database = await createDatabase(SERVER);
    await database.upgrade();
    const real = await startInstance({}, database.db);
    const { cloud, root, rows } = real;
    const boss = await cloud.signUp("Olive");
    const machine = await linkMachine(boss, real);
    const org = `/v1/admin/orgs/${boss.orgId}`;
    await done(
      boss.api("POST", `/v1/orgs/${boss.orgId}/issue-scopes`, { key: "RACE", name: "Race" }),
    );
    const issue = { title: "Login fails", body: "", labels: [], assignees: [] };
    const issues = "/v1/issue-scopes/RACE/issues";
    await done(boss.api("POST", issues, issue));
    const { id } = (
      await done(
        boss.api("POST", `${issues}/RACE-1/dispatch`, {
          targetEnvironmentId: machine.environmentId,
        }),
      )
    ).json;
    const claims = await Promise.all(Array.from({ length: 20 }, () => machine.claim(id)));
    expect(claims.map(({ status }) => status).toSorted()).toEqual([
      200,
      ...Array.from({ length: 19 }, () => 409),
    ]);

    const rule = {
      scopeKey: "RACE",
      name: "Label",
      triggerType: "label_added",
      triggerLabel: "agent",
      targetEnvironmentId: machine.environmentId,
      promptTemplate: "Go",
    };
    const { id: ruleId } = (await done(boss.api("POST", `${org}/dispatch-rules`, rule))).json;
    const { endpoint } = (
      await done(
        boss.api("POST", `${org}/chatops-endpoints`, {
          scopeKey: "RACE",
          provider: "generic",
          name: "Alerts",
          defaultRuleId: ruleId,
        }),
      )
    ).json;
    // At once, one rule still puts one agent on an issue.
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        boss.api("PATCH", `${issues}/RACE-1`, { labels: index % 2 === 0 ? ["agent"] : [] }),
      ),
    );
    await done(boss.api("PATCH", `${issues}/RACE-1`, { labels: [] }));
    await done(boss.api("PATCH", `${issues}/RACE-1`, { labels: ["agent"] }));
    expect(
      await rows(`select id from cabricode_issue_dispatches where rule_id = '${ruleId}'`),
    ).toHaveLength(1);

    const mixed = await Promise.all(
      Array.from({ length: 120 }, async (_, index) => {
        const { api } = boss;
        switch (index % 10) {
          case 0:
            return api("POST", `${issues}/RACE-1/dispatch`, { ruleId });
          case 1:
            return api("PUT", `${org}/dispatch-rules/${ruleId}`, rule);
          case 2:
            return api("PATCH", `${org}/chatops-endpoints/${endpoint.id}`, {
              defaultRuleId: ruleId,
            });
          case 3:
            return api("PATCH", `${issues}/RACE-1`, { labels: index % 4 === 0 ? ["agent"] : [] });
          case 4: {
            const listed = await machine.send(
              "GET",
              `/v1/environments/${machine.environmentId}/dispatches`,
            );
            const next = listed.status === 200 && listed.json.dispatches[0];
            if (!next) return listed;
            const claimed = await machine.claim(next.id);
            if (claimed.status !== 200) return claimed;
            return machine.complete(next.id, { status: "completed", threadId: `t-${index}` });
          }
          case 5:
            return api("POST", issues, { ...issue, labels: ["agent"] });
          case 6: {
            const made = await api("POST", `${org}/dispatch-rules`, { ...rule, name: "Brief" });
            return made.status === 200
              ? api("DELETE", `${org}/dispatch-rules/${made.json.id}`)
              : made;
          }
          case 7:
            await failAbandonedDispatches(cloud.db);
            return { status: 200 };
          case 8:
            return root.api("POST", `${org}/${index % 20 === 8 ? "suspend" : "unsuspend"}`, {});
          default:
            return api("PATCH", `${org}/issue-scopes/RACE`, { name: `Race ${index}` });
        }
      }),
    );
    // A suspended org hides from its owner (403, 404) and its machine (401), and refuses changes.
    expect(
      mixed
        .map(({ status }) => status)
        .filter((status) => ![200, 204, 401, 403, 404, 409].includes(status)),
    ).toEqual([]);
    await cloud.stop();
    expect(await database.drop()).toBe(0);
  });

  it("deletes a rule of 40 endpoints while their secrets are encrypted again, without a deadlock", async () => {
    const database = await createDatabase(SERVER);
    await database.upgrade();
    const real = await startInstance({}, database.db);
    const { cloud, rows } = real;
    const boss = await cloud.signUp("Olive");
    const machine = await linkMachine(boss, real);
    const org = `/v1/admin/orgs/${boss.orgId}`;
    await done(
      boss.api("POST", `/v1/orgs/${boss.orgId}/issue-scopes`, { key: "RACE", name: "Race" }),
    );
    const newEndpoint = { scopeKey: "RACE", provider: "generic", name: "Alerts" };
    for (let index = 0; index < 40; index++) {
      await done(boss.api("POST", `${org}/chatops-endpoints`, newEndpoint));
    }
    for (let round = 0; round < 40; round++) {
      const rule = {
        scopeKey: "RACE",
        name: "Brief",
        triggerType: "manual",
        targetEnvironmentId: machine.environmentId,
        promptTemplate: "Go",
      };
      const { id } = (await done(boss.api("POST", `${org}/dispatch-rules`, rule))).json;
      await rows(`update cabricode_chatops_endpoints set default_rule_id = '${id}'`);
      await Promise.all([
        done(boss.api("DELETE", `${org}/dispatch-rules/${id}`)),
        ...Array.from({ length: 4 }, () => cloud.run(reencryptSecrets)),
      ]);
    }
    expect(
      await rows(
        "select count(*)::int as times from cabricode_chatops_endpoints where default_rule_id is null",
      ),
    ).toEqual([{ times: 40 }]);
    await cloud.stop();
    expect(await database.drop()).toBe(0);
  });
});
