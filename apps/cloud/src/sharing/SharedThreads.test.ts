import { eq, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import { SHARED_THREAD_MAX_BYTES } from "@t3tools/contracts/cabricodeCloud";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { member, organization, user } from "../persistence/auth-schema.ts";
import { auditLogs, sharedThreadSnapshots } from "../persistence/schema.ts";
import { type Cloud, type CloudUser, makeMachine, startCloud } from "../testkit/cloudServer.ts";
import * as SharedThreads from "./SharedThreads.ts";

let cloud: Cloud;
let root: CloudUser;
/** Owner, two members and a viewer of one org, `orgId`. */
let owner: CloudUser;
let writer: CloudUser;
let colleague: CloudUser;
let viewer: CloudUser;
let outsider: CloudUser;
let orgId: string;
beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true });
  [root, owner, writer, colleague, viewer, outsider] = (await Promise.all(
    ["Root", "Olive", "Wren", "Cole", "Vic", "Oscar"].map((name) => cloud.signUp(name)),
  )) as [CloudUser, CloudUser, CloudUser, CloudUser, CloudUser, CloudUser];
  orgId = owner.orgId;
  await cloud.db.update(user).set({ role: "superadmin" }).where(eq(user.id, root.id));
  await cloud.join(owner, writer, "member");
  await cloud.join(owner, colleague, "member");
  await cloud.join(owner, viewer, "viewer");
});
afterAll(() => cloud.stop());

const draft = (overrides: object = {}) => ({
  environmentId: "env-1",
  threadId: "thread-1",
  title: "Fix the login",
  projectTitle: "web",
  visibility: "link",
  expiresInDays: 7,
  content: {
    version: 1,
    repository: "github.com/acme/web",
    branch: "main",
    items: [{ kind: "user", text: "Why does it fail?" }],
  },
  ...overrides,
});
const withText = (text: string) =>
  draft({ content: { ...draft().content, items: [{ kind: "user", text }] } });
const sharePath = (org = orgId) => `/v1/orgs/${org}/shared-threads`;
const share = async (who: CloudUser, overrides: object = {}) => {
  const reply = await who.api("POST", sharePath(), draft(overrides));
  expect(reply.status, reply.text).toBe(200);
  const { snapshot, url } = reply.json;
  return { reply, snapshot, url, id: snapshot.id as string, token: new URL(url).hash.slice(1) };
};
const shareWithOrg = (who: CloudUser) => share(who, { visibility: "org", expiresInDays: null });
const read = (id: string, credential?: string) =>
  cloud.client(credential === undefined ? {} : { authorization: `Bearer ${credential}` })(
    "GET",
    `/v1/shared-threads/${id}`,
  );
const rowOf = async (id: string) =>
  (await cloud.db.select().from(sharedThreadSnapshots).where(eq(sharedThreadSnapshots.id, id)))[0]!;
const auditOf = (id: string) =>
  cloud.db.select().from(auditLogs).where(eq(auditLogs.targetId, id)).orderBy(auditLogs.createdAt);
const membership = (who: CloudUser) =>
  sql`${member.organizationId} = ${orgId} and ${member.userId} = ${who.id}`;
/** Every refusal reads the same, whatever its reason. */
const expectNotFound = async (id: string, credential?: string) => {
  const reply = await read(id, credential);
  expect({ status: reply.status, body: reply.json }).toEqual({
    status: 404,
    body: { _tag: "CabriCodeNotFoundError", detail: "Shared conversation not found." },
  });
};

describe("a link", () => {
  it("opens the conversation to whoever holds it, without saying where it ran", async () => {
    const { reply, snapshot, url, id, token } = await share(writer);
    expect(url).toMatch(new RegExp(`^http://app\\.test/shared/${id}#cabshare_[A-Za-z0-9_-]{43}$`));
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(snapshot).toMatchObject({ orgId, createdByUserId: writer.id, createdByName: "Wren" });

    const opened = await read(id, token);
    expect(opened.headers["cache-control"]).toBe("no-store");
    expect(opened.json.content).toEqual(draft().content);
    const { orgId: _org, environmentId: _env, threadId: _thread, ...shown } = snapshot;
    expect(opened.json.summary).toEqual(shown);

    expect(JSON.stringify(await rowOf(id))).not.toContain(token);
    const [entry] = await auditOf(id);
    expect(entry).toMatchObject({
      action: "shared_thread.created",
      orgId,
      actorUserId: writer.id,
      ipAddress: expect.any(String),
    });
    expect(entry!.metadata).toEqual({ visibility: "link", expiresAt: snapshot.expiresAt });
  });

  it("must expire", async () => {
    expect((await writer.api("POST", sharePath(), draft({ expiresInDays: null }))).status).toBe(
      400,
    );
    expect((await writer.api("POST", sharePath(), draft({ expiresInDays: 90 }))).status).toBe(400);
  });

  it("opens to nothing but its own secret", async () => {
    const { id, token } = await share(writer);
    const other = await share(writer);
    await expectNotFound(id);
    await expectNotFound(id, other.token);
    await expectNotFound(id, `${token}x`);
    await expectNotFound(id, writer.jwt);
    await expectNotFound("not-a-uuid", token);
    await expectNotFound("00000000-0000-4000-8000-000000000000", token);
    expect((await read(id, token)).status).toBe(200);
  });

  it("works only while its creator could still make it", async () => {
    const { id, token } = await share(colleague);
    const setRole = (role: string) =>
      cloud.db.update(member).set({ role }).where(membership(colleague));
    await setRole("viewer");
    await expectNotFound(id, token);
    await setRole("member");
    expect((await read(id, token)).status).toBe(200);

    const setBanned = (banned: boolean) =>
      cloud.db.update(user).set({ banned }).where(eq(user.id, colleague.id));
    await setBanned(true);
    await expectNotFound(id, token);
    await setBanned(false);

    const setSuspended = (suspendedAt: ReturnType<typeof sql> | null) =>
      cloud.db.update(organization).set({ suspendedAt }).where(eq(organization.id, orgId));
    await setSuspended(sql`now()`);
    await expectNotFound(id, token);
    await setSuspended(null);
    expect((await read(id, token)).status).toBe(200);
  });

  it("follows what the org allows, also once it exists", async () => {
    const settings = async (input: object) => {
      const reply = await owner.api("PATCH", `/v1/admin/orgs/${orgId}/settings`, input);
      expect(reply.status, reply.text).toBe(200);
    };
    const { id, token } = await share(writer, { expiresInDays: 30 });
    await settings({ maxShareLinkDays: 7 });
    expect(await writer.api("POST", sharePath(), draft({ expiresInDays: 30 }))).toMatchObject({
      status: 403,
      json: { detail: "Public share links in this organization may last at most 7 days." },
    });
    await share(writer, { expiresInDays: 7 });
    // The limit is for new ones, and none for what stays inside the org.
    expect((await read(id, token)).status).toBe(200);

    await settings({ allowPublicShareLinks: false });
    expect(await writer.api("POST", sharePath(), draft())).toMatchObject({
      status: 403,
      json: { detail: "Public share links are disabled for this organization." },
    });
    await expectNotFound(id, token);
    const internal = await shareWithOrg(writer);
    expect((await read(internal.id, colleague.jwt)).status).toBe(200);

    await settings({ allowPublicShareLinks: true, maxShareLinkDays: null });
    expect((await read(id, token)).status).toBe(200);
  });

  it("expires, and then loses its content", async () => {
    const { id, token } = await share(writer);
    const lasting = await share(writer);
    await cloud.db
      .update(sharedThreadSnapshots)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(sharedThreadSnapshots.id, id));
    await expectNotFound(id, token);
    expect((await rowOf(id)).snapshot).not.toBeNull();
    await cloud.run(
      SharedThreads.SharedThreads.pipe(Effect.flatMap((sharing) => sharing.pruneExpired)),
    );
    expect(await rowOf(id)).toMatchObject({ snapshot: null, revokedAt: null });
    expect((await read(lasting.id, lasting.token)).status).toBe(200);
  });
});

describe("a conversation shared with the org", () => {
  it("opens to its current members alone", async () => {
    const { url, id } = await shareWithOrg(writer);
    expect(url).toBe(`http://app.test/shared/${id}`);
    const opened = await read(id, viewer.jwt);
    expect(opened.json.summary).toMatchObject({
      orgId,
      environmentId: "env-1",
      threadId: "thread-1",
      expiresAt: null,
    });
    await expectNotFound(id);
    await expectNotFound(id, outsider.jwt);
    await expectNotFound(id, root.jwt);
    // Neither a link's secret nor a session token, which is no JWT.
    await expectNotFound(id, (await share(writer)).token);
    await expectNotFound(id, viewer.sessionToken);
    const [removed] = await cloud.db.delete(member).where(membership(viewer)).returning();
    await expectNotFound(id, viewer.jwt);
    await cloud.db.insert(member).values(removed!);
  });
});

describe("publishing", () => {
  it("is for people who may write in the org", async () => {
    const send = (who: CloudUser) => who.api("POST", sharePath(), draft());
    expect((await send(viewer)).status).toBe(403);
    expect((await send(outsider)).status).toBe(404);
    const { environmentCredential } = await cloud.link(owner, makeMachine());
    const apiKey = (await owner.auth("POST", "/api/auth/api-key/create", { name: "ci" })).json.key;
    for (const credential of [environmentCredential, apiKey, owner.sessionToken]) {
      const agent = cloud.client({ authorization: `Bearer ${credential}` });
      expect((await agent("POST", sharePath(), draft())).status).toBe(401);
      expect((await agent("GET", sharePath())).status).toBe(401);
    }
  });

  it("cleans what a client did not", async () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const { id, token, snapshot } = await share(writer, {
      title: `Use ${secret}`,
      projectTitle: "/home/olive/web",
      content: {
        version: 1,
        repository: "github.com/acme/web",
        branch: `fix/${secret}`,
        items: [
          { kind: "user", text: `token ${secret} in /home/olive/.env\0` },
          // Would keep the patterns busy for minutes at the largest size.
          { kind: "assistant", text: `before ${"sk-".repeat(300_000)} after` },
        ],
      },
    });
    expect(snapshot).toMatchObject({ title: "Use [redacted]", projectTitle: "~/web" });
    expect((await read(id, token)).json.content).toEqual({
      version: 1,
      repository: "github.com/acme/web",
      branch: "fix/[redacted]",
      items: [
        { kind: "user", text: "token [redacted] in ~/.env" },
        { kind: "assistant", text: "before [redacted] after" },
      ],
    });
  });

  it("stops at 200 active ones for each person", async () => {
    const busy = await cloud.signUp("Busy");
    await cloud.join(owner, busy, "member");
    await cloud.db.insert(sharedThreadSnapshots).values(
      Array.from({ length: 199 }, () => ({
        orgId,
        environmentId: "env-1" as never,
        threadId: "thread-1" as never,
        title: "Old",
        projectTitle: "web",
        createdByUserId: busy.id,
        visibility: "org" as const,
        snapshot: draft().content as never,
      })),
    );
    const replies = await Promise.all([1, 2].map(() => busy.api("POST", sharePath(), draft())));
    expect(replies.map(({ status }) => status).toSorted()).toEqual([200, 400]);
    const { snapshot } = replies.find(({ status }) => status === 200)!.json;
    expect((await busy.api("DELETE", `${sharePath()}/${snapshot.id}`)).status).toBe(204);
    await share(busy);
    await cloud.db
      .delete(sharedThreadSnapshots)
      .where(eq(sharedThreadSnapshots.createdByUserId, busy.id));
  });
});

it("limits how often each person publishes", async () => {
  const [eager, other] = [await cloud.signUp("Eager"), await cloud.signUp("Patient")];
  const publish = (who: CloudUser) => who.api("POST", sharePath(who.orgId), draft());
  const replies = await Promise.all(Array.from({ length: 21 }, () => publish(eager)));
  const refused = replies.filter(({ status }) => status !== 200);
  expect(refused.map(({ status }) => status)).toEqual([429]);
  expect(refused[0]!.json).toMatchObject({ _tag: "CabriCodeRateLimitError" });
  expect((await publish(other)).status).toBe(200);
});

describe("request bodies", () => {
  const MIB = 1024 * 1024;
  it("have room for a long conversation, and no more", async () => {
    const words = (bytes: number) => "word ".repeat(bytes / 5);
    expect((await writer.api("POST", sharePath(), withText(words(1.9 * MIB)))).status).toBe(200);
    const tooLarge = withText(words(SHARED_THREAD_MAX_BYTES));
    expect((await writer.api("POST", sharePath(), tooLarge)).status).toBe(413);
    // Not even read for someone who is not signed in.
    expect((await cloud.client()("POST", sharePath(), tooLarge)).status).toBe(401);
  });

  it("are small everywhere else, with or without their length", async () => {
    const body = JSON.stringify({ name: "x".repeat(MIB) });
    const json = { "content-type": "application/json", origin: "http://app.test" };
    for (const path of ["/v1/bootstrap/setup", "/api/auth/sign-in/email", "/v1/host-requests"]) {
      for (const headers of [json, { ...json, "transfer-encoding": "chunked" }]) {
        const reply = await cloud.client()("POST", path, body, { headers });
        expect(reply.status, path).toBe(413);
      }
    }
    expect(
      (await owner.api("POST", `/v1/orgs/${orgId}/issue-scopes`, { name: "x".repeat(MIB) })).status,
    ).toBe(413);
  });
});

type Page = { items: Array<{ id: string; orgId: string }>; nextCursor: string | null };
const list = async (who: CloudUser, path: string) => {
  const reply = await who.api("GET", path);
  expect(reply.status, reply.text).toBe(200);
  return reply.json as Page;
};

describe("the lists", () => {
  it("page through what is active, and never carry content or secrets", async () => {
    const team = await cloud.signUp("Teamlead");
    const path = sharePath(team.orgId);
    const ids: Array<string> = [];
    for (let count = 0; count < 5; count++) {
      const reply = await team.api("POST", path, draft());
      ids.unshift(reply.json.snapshot.id);
    }
    // One instant for all, so only the id tells them apart.
    await cloud.db
      .update(sharedThreadSnapshots)
      .set({ createdAt: sql`timestamptz '2026-01-02T03:04:05.678Z'` })
      .where(eq(sharedThreadSnapshots.orgId, team.orgId));
    const [expired, revoked, ...active] = ids;
    await cloud.db
      .update(sharedThreadSnapshots)
      .set({ expiresAt: sql`now()` })
      .where(eq(sharedThreadSnapshots.id, expired!));
    expect((await team.api("DELETE", `${path}/${revoked}`)).status).toBe(204);

    for (const base of [`${path}?`, `/v1/admin/shared-threads?orgId=${team.orgId}&`]) {
      const paged: Array<string> = [];
      let cursor: string | null = null;
      do {
        const page: Page = await list(team, `${base}limit=2${cursor ? `&cursor=${cursor}` : ""}`);
        paged.push(...page.items.map(({ id }) => id));
        expect(JSON.stringify(page)).not.toMatch(/Why does it fail|cabshare_|okenHash/);
        cursor = page.nextCursor;
      } while (cursor !== null);
      expect(paged.toSorted()).toEqual(active.toSorted());
      expect((await team.api("GET", `${base}cursor=nonsense`)).status).toBe(400);
    }
    expect((await outsider.api("GET", path)).status).toBe(404);
  });

  it("show an org's managers that org alone, and a superadmin every org", async () => {
    const ours = await share(writer);
    const theirs = (await outsider.api("POST", sharePath(outsider.orgId), draft())).json.snapshot;
    const admin = "/v1/admin/shared-threads";
    const idsFor = async (who: CloudUser, query = "") =>
      (await list(who, `${admin}?limit=200${query}`)).items.map(({ id }) => id);
    expect(await idsFor(owner)).toContain(ours.id);
    expect(await idsFor(owner)).not.toContain(theirs.id);
    expect(await idsFor(root)).toEqual(expect.arrayContaining([ours.id, theirs.id]));
    expect(await idsFor(root, `&orgId=${orgId}`)).not.toContain(theirs.id);
    expect((await owner.api("GET", `${admin}?orgId=${outsider.orgId}`)).status).toBe(404);
  });
});

describe("revoking", () => {
  const expectRevoked = async (id: string, by: CloudUser, token: string) => {
    await expectNotFound(id, token);
    expect(await rowOf(id)).toMatchObject({ snapshot: null, revokedAt: expect.any(Date) });
    const entries = await auditOf(id);
    expect(entries.at(-1)).toMatchObject({
      action: "shared_thread.revoked",
      orgId,
      actorUserId: by.id,
      ipAddress: expect.any(String),
    });
  };

  it("is for its creator and the org's managers, and deletes the content", async () => {
    const mine = await share(writer);
    const path = `${sharePath()}/${mine.id}`;
    expect((await colleague.api("DELETE", path)).status).toBe(403);
    expect((await outsider.api("DELETE", path)).status).toBe(404);
    // Naming it under an org one does manage does not help.
    expect((await outsider.api("DELETE", `${sharePath(outsider.orgId)}/${mine.id}`)).status).toBe(
      404,
    );
    expect((await read(mine.id, mine.token)).status).toBe(200);
    expect((await writer.api("DELETE", path)).status).toBe(204);
    await expectRevoked(mine.id, writer, mine.token);
    expect((await writer.api("DELETE", path)).status).toBe(404);
    expect((await writer.api("DELETE", `${sharePath()}/not-a-uuid`)).status).toBe(404);

    const other = await share(writer);
    expect((await owner.api("DELETE", `${sharePath()}/${other.id}`)).status).toBe(204);
    await expectRevoked(other.id, owner, other.token);
  });

  it("works from the dashboard inside the caller's reach", async () => {
    for (const by of [owner, root]) {
      const { id, token } = await share(writer);
      const path = `/v1/admin/shared-threads/${id}`;
      expect((await outsider.api("DELETE", path)).status).toBe(404);
      // Manages their own org, not this one.
      expect((await writer.api("DELETE", path)).status).toBe(404);
      expect((await by.api("DELETE", path)).status).toBe(204);
      await expectRevoked(id, by, token);
      expect((await by.api("DELETE", path)).status).toBe(404);
    }
  });
});
