/**
 * Who may publish a copy of a conversation, who may open it, and what is left when it ends: every
 * boundary from both sides, against the production server on a migrated Postgres.
 */
import {
  type Cloud,
  type CloudUser,
  makeMachine,
  startCloud,
} from "@cabricode/cloud/testkit/cloudServer";
import { SHARED_THREAD_MAX_BYTES } from "@t3tools/contracts/cabricodeCloud";
import { sanitizeSharedText } from "@t3tools/shared/cabricodeSharedText";
import * as Effect from "effect/Effect";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import * as SharedThreads from "../../apps/cloud/src/sharing/SharedThreads.ts";

const MIB = 1024 * 1024;
const ADMIN_PATH = "/v1/admin/shared-threads";
const TITLE = "Fix the login page";

let cloud: Cloud;
let root: CloudUser;
let outsider: CloudUser;
/** All in the owner's org. */
let owner: CloudUser;
let admin: CloudUser;
let member: CloudUser;
let viewer: CloudUser;

const newMember = async (name: string, role = "member") => {
  const who = await cloud.signUp(name);
  await cloud.join(owner, who, role);
  await who.auth("POST", "/api/auth/organization/set-active", { organizationId: owner.orgId });
  return who;
};
beforeAll(async () => {
  cloud = await startCloud({ allowPublicSignup: true });
  // The first account of an instance manages it.
  root = await cloud.signUp("Root");
  await cloud.db.execute(`update "user" set role = 'superadmin' where id = '${root.id}'`);
  [owner, outsider] = [await cloud.signUp("Olive"), await cloud.signUp("Oscar")];
  admin = await newMember("Adam", "admin");
  member = await newMember("Mel");
  viewer = await newMember("Vic", "viewer");
});
afterAll(() => cloud.stop());

const draft = (overrides: object = {}, text = "Why does it fail?") => ({
  environmentId: "secret-environment",
  threadId: "secret-thread",
  title: TITLE,
  projectTitle: "web",
  visibility: "link",
  expiresInDays: 7,
  content: {
    version: 1,
    repository: "github.com/acme/web",
    branch: "main",
    items: [{ kind: "user", text }],
  },
  ...overrides,
});
const sharePath = (orgId = owner.orgId) => `/v1/orgs/${orgId}/shared-threads`;
const share = async (who: CloudUser, overrides: object = {}, text?: string) => {
  const reply = await who.api("POST", sharePath(), draft(overrides, text));
  expect(reply.status, reply.text).toBe(200);
  const { snapshot, url } = reply.json as { snapshot: { id: string }; url: string };
  return { ...snapshot, url, token: new URL(url).hash.slice(1) };
};
const FOR_ORG = { visibility: "org", expiresInDays: null };
const bearer = (credential: string) => cloud.client({ authorization: `Bearer ${credential}` });
const read = (id: string, credential?: string) =>
  (credential === undefined ? cloud.client() : bearer(credential))(
    "GET",
    `/v1/shared-threads/${id}`,
  );
const readStatus = async (id: string, credential?: string) => (await read(id, credential)).status;

const rows = async (query: string) =>
  ((await cloud.db.execute(query)) as { rows: Array<Record<string, unknown>> }).rows;
const stored = async (id: string) =>
  (await rows(`select * from cabricode_shared_thread_snapshots where id = '${id}'`))[0]!;
const memberPath = async (who: CloudUser) => {
  const [row] = await rows(
    `select id from member where organization_id = '${owner.orgId}' and user_id = '${who.id}'`,
  );
  return `/v1/admin/orgs/${owner.orgId}/members/${row!.id}`;
};
const idsIn = async (who: CloudUser, path: string) => {
  const reply = await who.api("GET", path);
  expect(reply.status, reply.text).toBe(200);
  return (reply.json.items as Array<{ id: string }>).map(({ id }) => id);
};

describe("creating, listing and revoking", () => {
  it("is for whoever may write in the org, and managers may revoke anyone's", async () => {
    for (const who of [owner, admin, member]) {
      const { id, token } = await share(who);
      expect(await idsIn(who, sharePath())).toContain(id);
      expect((await who.api("DELETE", `${sharePath()}/${id}`)).status).toBe(204);
      expect(await readStatus(id, token)).toBe(404);
      expect(await idsIn(who, sharePath())).not.toContain(id);
    }
    for (const manager of [owner, admin]) {
      const { id } = await share(member);
      expect((await manager.api("DELETE", `${sharePath()}/${id}`)).status).toBe(204);
    }
    const { id } = await share(owner);
    expect((await member.api("DELETE", `${sharePath()}/${id}`)).status).toBe(403);
  });

  it("is not for a viewer, who only reads, nor for anyone outside, who sees no org", async () => {
    const { id, token } = await share(member);
    expect((await viewer.api("POST", sharePath(), draft())).status).toBe(403);
    expect((await viewer.api("DELETE", `${sharePath()}/${id}`)).status).toBe(403);
    expect(await idsIn(viewer, sharePath())).toContain(id);
    for (const stranger of [outsider, root]) {
      expect((await stranger.api("POST", sharePath(), draft())).status).toBe(404);
      expect((await stranger.api("GET", sharePath())).status).toBe(404);
      expect((await stranger.api("DELETE", `${sharePath()}/${id}`)).status).toBe(404);
    }
    expect(await readStatus(id, token)).toBe(200);
  });

  it("takes a person's session: no machine, API key or link", async () => {
    const { id, token } = await share(owner);
    const { environmentCredential } = await cloud.link(owner, makeMachine());
    expect(environmentCredential).toMatch(/^t3env_/);
    const apiKey = (await owner.auth("POST", "/api/auth/api-key/create", { name: "ci" })).json.key;
    for (const credential of [environmentCredential, apiKey, token]) {
      const agent = bearer(credential);
      for (const reply of [
        await agent("POST", sharePath(), draft()),
        await agent("GET", sharePath()),
        await agent("DELETE", `${sharePath()}/${id}`),
        await agent("GET", ADMIN_PATH),
        await agent("DELETE", `${ADMIN_PATH}/${id}`),
      ]) {
        expect([401, 403]).toContain(reply.status);
      }
    }
    expect(await readStatus(id, token)).toBe(200);
  });

  it("stops at 200 active ones for each person", async () => {
    const busy = await newMember("Busy");
    const { id } = await share(busy);
    await cloud.db.execute(
      `insert into cabricode_shared_thread_snapshots
         (org_id, environment_id, thread_id, title, project_title, created_by_user_id, visibility, snapshot_json)
       select org_id, environment_id, thread_id, title, project_title, created_by_user_id, 'org', snapshot_json
       from cabricode_shared_thread_snapshots, generate_series(1, 199) where id = '${id}'`,
    );
    expect((await busy.api("POST", sharePath(), draft())).status).toBe(400);
    await share(member);
    expect((await busy.api("DELETE", `${sharePath()}/${id}`)).status).toBe(204);
    await share(busy);
    await cloud.db.execute(
      `delete from cabricode_shared_thread_snapshots where created_by_user_id = '${busy.id}'`,
    );
  });
});

describe("one person cannot wear the server out", () => {
  it("H1: with text made to slow the cleaning down", async () => {
    const fill = (part: string) => part.repeat(Math.floor((2 * MIB - 1024) / part.length));
    const hostile = [
      `${"a".repeat(2048)} `,
      `${"a.".repeat(256)} `,
      `${"-eyJa".repeat(102)} `,
      `${"eyJa.".repeat(102)} `,
      `${"a".repeat(500)}://${"b".repeat(1500)} `,
      "a://b",
      'token="',
    ].map(fill);
    // Against ordinary text of the same size, so that a busy machine does not change the answer.
    const cost = (text: string) =>
      Math.min(
        ...[1, 2, 3].map(() => {
          const start = process.threadCpuUsage();
          sanitizeSharedText(text);
          return process.threadCpuUsage(start).user;
        }),
      );
    const ordinary = cost(fill("The quick brown fox jumps over the lazy dog. "));
    for (const text of hostile) {
      // 30 to 100 times as much before the bounds, and 3 times at most with them.
      expect(cost(text) / ordinary, text.slice(0, 20)).toBeLessThan(10);
    }
    // And the secrets the bounds are about are still found.
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2ln";
    expect(sanitizeSharedText(`x-${jwt} ${"s".repeat(60)}://u:hunter2@db`)).not.toMatch(
      /eyJ|hunter2/,
    );
    const hasty = await newMember("Hostile");
    await share(hasty, {}, hostile[0]!.slice(0, 1.9 * MIB));
  });

  it("H1: by creating without end", async () => {
    const hasty = await newMember("Hasty");
    const statuses: Array<number> = [];
    let refusal: Awaited<ReturnType<typeof hasty.api>> | undefined;
    // Two limits' worth, because the clock may start a new minute on the way.
    while (!statuses.includes(429) && statuses.length < 41) {
      const reply = await hasty.api("POST", sharePath(), draft());
      statuses.push(reply.status);
      refusal = reply;
    }
    expect(statuses.length).toBeGreaterThan(20);
    expect(statuses.at(-1)).toBe(429);
    expect(refusal!.json).toMatchObject({
      _tag: "CabriCodeRateLimitError",
      detail: expect.stringContaining("too quickly"),
      retryAfterSeconds: Number(refusal!.headers["retry-after"]),
    });
    // Theirs alone.
    await share(member);
  });

  it("H2: with an id that is long, or that Postgres refuses", async () => {
    const LONGEST = 191;
    const before = await rows("select count(*) from cabricode_shared_thread_snapshots");
    for (const field of ["environmentId", "threadId"]) {
      for (const id of ["x".repeat(LONGEST + 1), "x".repeat(MIB), "a\0b", "a\nb", "a\x7fb"]) {
        const reply = await member.api("POST", sharePath(), draft({ [field]: id }));
        expect(reply.status, `${field} ${JSON.stringify(id.slice(0, 5))}`).toBe(400);
      }
    }
    expect(await rows("select count(*) from cabricode_shared_thread_snapshots")).toEqual(before);
    // A machine that is not linked still can.
    await share(member, { environmentId: "e".repeat(LONGEST), threadId: "t".repeat(LONGEST) });
  });
});

describe("a link", () => {
  it("must expire", async () => {
    expect((await owner.api("POST", sharePath(), draft({ expiresInDays: null }))).status).toBe(400);
  });

  it("opens with its own secret alone, and does not say where the conversation ran", async () => {
    const { id, token, url } = await share(member);
    // Only the fragment carries the secret: browsers send it to no server.
    expect(url.split("#")[0]).not.toContain("cabshare_");
    expect(token).toMatch(/^cabshare_/);
    const opened = await read(id, token);
    expect(opened.status).toBe(200);
    expect(opened.json.content).toEqual(draft().content);
    expect(opened.text).not.toMatch(/environmentId|threadId|secret-|orgId/);

    const other = await share(member);
    for (const wrong of [undefined, other.token, `${token}x`, "cabshare_", owner.jwt, root.jwt]) {
      expect(await readStatus(id, wrong)).toBe(404);
    }
  });

  it("never opens what was shared with the org, which its members open", async () => {
    const forOrg = await share(member, FOR_ORG);
    const link = await share(member);
    expect(forOrg.url).not.toContain("#");
    for (const reader of [owner, admin, member, viewer]) {
      expect(await readStatus(forOrg.id, reader.jwt)).toBe(200);
    }
    for (const wrong of [undefined, link.token, outsider.jwt, root.jwt]) {
      expect(await readStatus(forOrg.id, wrong)).toBe(404);
    }
  });

  it("ends the moment its creator could no longer make it", async () => {
    const endings: Record<string, (who: CloudUser) => Promise<{ status: number }>> = {
      banned: (who) => root.api("POST", `/v1/admin/users/${who.id}/ban`, {}),
      demoted: async (who) =>
        owner.api("PATCH", `${await memberPath(who)}/role`, { role: "viewer" }),
      removed: async (who) => owner.api("DELETE", await memberPath(who)),
    };
    for (const [how, end] of Object.entries(endings)) {
      const creator = await newMember(`Creator-${how}`);
      const { id, token } = await share(creator);
      expect(await readStatus(id, token), how).toBe(200);
      expect((await end(creator)).status, how).toBe(204);
      expect(await readStatus(id, token), how).toBe(404);
    }
  });

  it("L5: stays closed when its creator is removed and joins again", async () => {
    const creator = await newMember("Boomerang");
    const { id, token } = await share(creator);
    expect((await owner.api("DELETE", await memberPath(creator))).status).toBe(204);
    await cloud.join(owner, creator, "member");
    expect((await stored(id)).snapshot_json).not.toBeNull();
    expect(await readStatus(id, token)).toBe(404);
    const again = await share(creator);
    expect(await readStatus(again.id, again.token)).toBe(200);
  });
});

describe("what ends a snapshot deletes its content", () => {
  it("when it is revoked, from the org or from the dashboard", async () => {
    for (const path of [sharePath(), ADMIN_PATH]) {
      const { id, token } = await share(member);
      expect((await stored(id)).snapshot_json).not.toBeNull();
      expect((await owner.api("DELETE", `${path}/${id}`)).status).toBe(204);
      expect(await readStatus(id, token)).toBe(404);
      expect(await stored(id)).toMatchObject({
        snapshot_json: null,
        revoked_at: expect.anything(),
      });
    }
  });

  it("when it expires", async () => {
    const [expired, lasting] = [await share(member), await share(member)];
    await cloud.db.execute(
      `update cabricode_shared_thread_snapshots set expires_at = now() - interval '1 second' where id = '${expired.id}'`,
    );
    expect(await readStatus(expired.id, expired.token)).toBe(404);
    await cloud.run(
      SharedThreads.SharedThreads.pipe(Effect.flatMap((sharing) => sharing.pruneExpired)),
    );
    expect((await stored(expired.id)).snapshot_json).toBeNull();
    expect(await readStatus(lasting.id, lasting.token)).toBe(200);
  });
});

describe("what is stored", () => {
  it("has room for a long conversation where one is expected, and nowhere else", async () => {
    const words = (bytes: number) => "word ".repeat(Math.ceil(bytes / 5));
    const setup = { name: words(MIB) };
    expect((await cloud.client()("POST", "/v1/bootstrap/setup", setup)).status).toBe(413);
    const { id, token } = await share(member, {}, words(1.5 * MIB));
    expect(await readStatus(id, token)).toBe(200);
    const tooLarge = draft({}, words(SHARED_THREAD_MAX_BYTES));
    expect((await member.api("POST", sharePath(), tooLarge)).status).toBe(413);
  });

  it("holds no secret, home folder, or text that Postgres refuses", async () => {
    const secrets = [`ghp_${"a1B2".repeat(9)}`, `sk-ant-api03-${"aB3".repeat(20)}`];
    const { id, token } = await share(
      member,
      { title: `Use ${secrets[0]}\0`, projectTitle: "web\uD800" },
      `${secrets.join(" and ")} from /home/mel/.env\0 \uD83D end`,
    );
    const opened = await read(id, token);
    expect(opened.status).toBe(200);
    const [{ text }] = opened.json.content.items;
    expect(text).toContain("[redacted] and [redacted] from ~/.env");
    expect(text.isWellFormed()).toBe(true);
    expect(opened.json.summary.title).toBe("Use [redacted]");
    const row = JSON.stringify(await stored(id));
    for (const leaked of [...secrets, "/home/mel", "\\u0000", token]) {
      expect(row).not.toContain(leaked);
    }
  });

  it("leaves neither the secret, the address nor the title in the audit log", async () => {
    const { id, token, url } = await share(member);
    await member.api("DELETE", `${sharePath()}/${id}`);
    const entries = await rows(`select * from cabricode_audit_logs where target_id = '${id}'`);
    expect(entries.map(({ action }) => action).toSorted()).toEqual([
      "shared_thread.created",
      "shared_thread.revoked",
    ]);
    const log = JSON.stringify(await rows("select * from cabricode_audit_logs"));
    for (const leaked of [token, "cabshare_", url, "/shared/", TITLE]) {
      expect(log).not.toContain(leaked);
    }
  });
});

describe("the dashboard", () => {
  it("shows and revokes in the orgs its user manages, and everywhere for a superadmin", async () => {
    const ours = await share(member);
    const theirs = (await outsider.api("POST", sharePath(outsider.orgId), draft())).json.snapshot;
    const seen = (who: CloudUser) => idsIn(who, `${ADMIN_PATH}?limit=200`);
    for (const manager of [owner, admin]) {
      expect(await seen(manager)).toContain(ours.id);
      expect(await seen(manager)).not.toContain(theirs.id);
      expect((await manager.api("GET", `${ADMIN_PATH}?orgId=${outsider.orgId}`)).status).toBe(404);
      expect((await manager.api("DELETE", `${ADMIN_PATH}/${theirs.id}`)).status).toBe(404);
    }
    // They manage the org they signed up with, and that alone.
    expect(await seen(member)).not.toContain(ours.id);
    expect((await member.api("DELETE", `${ADMIN_PATH}/${ours.id}`)).status).toBe(404);
    expect(await readStatus(ours.id, ours.token)).toBe(200);

    expect(await seen(root)).toEqual(expect.arrayContaining([ours.id, theirs.id]));
    for (const { id } of [ours, theirs]) {
      expect((await root.api("DELETE", `${ADMIN_PATH}/${id}`)).status).toBe(204);
      expect((await stored(id)).snapshot_json).toBeNull();
    }
    expect(await readStatus(ours.id, ours.token)).toBe(404);
  });
});
