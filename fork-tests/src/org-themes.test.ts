/** An org's themes and workspace defaults, from the dashboard's API to the people and machines that read them. */
import type { CloudUser } from "@cabricode/cloud/testkit/cloudServer";
import { makeMachine } from "@cabricode/cloud/testkit/cloudServer";
import { getStandardThemeColors } from "@t3tools/shared/themeColors";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { createDatabase } from "../../apps/cloud/src/testkit/realPostgres.ts";
import { done, type Instance, startInstance } from "./instance.ts";

const SERVER = process.env.CABRICODE_TEST_POSTGRES_URL ?? "";
const THEMES_MIGRATION = "20261230052752";

const definition = { appearance: "light", colors: { accent: "#0f766e" } };
const theme = (themeId: string, change: object = {}) => ({
  themeId,
  label: "Acme",
  definition: { ...definition, ...change },
});
const themesOf = (who: { readonly orgId: string }) => `/v1/admin/orgs/${who.orgId}/themes`;
const defaultsOf = (who: { readonly orgId: string }) =>
  `/v1/admin/orgs/${who.orgId}/workspace-defaults`;
const add = async (who: CloudUser, themeId: string, change?: object) =>
  (await done(who.api("POST", themesOf(who), theme(themeId, change)))).json;
const set = async (who: CloudUser, change: object, by = who) =>
  (await done(by.api("PATCH", defaultsOf(who), change))).json;
const read = async (who: { readonly orgId: string }, by: CloudUser) =>
  (await done(by.api("GET", `/v1/orgs/${who.orgId}/workspace-defaults`))).json;

const NO_DEFAULTS = {
  defaultThemeId: null,
  defaultThemeSetAt: null,
  themeLocked: false,
  defaultAppearance: null,
  defaultAppearanceSetAt: null,
  defaultSidebarRowLayout: null,
  defaultSidebarRowLayoutSetAt: null,
  recommendedModels: [],
  hiddenModels: [],
  defaultProvider: null,
  defaultModel: null,
};

let instance: Instance;
let owner: CloudUser;
beforeAll(async () => {
  instance = await startInstance();
  owner = await instance.cloud.signUp("Olive");
});
afterAll(() => instance.cloud.stop());

describe("an org's themes", () => {
  it("are kept whole, reach its members, and are named in the audit log without their CSS", async () => {
    const { cloud, root, rows } = instance;
    const [admin, viewer] = [await cloud.signUp("Adam"), await cloud.signUp("Vic")];
    await cloud.join(owner, admin, "admin");
    await cloud.join(owner, viewer, "viewer");
    const empty = (await done(owner.api("GET", themesOf(owner)))).json;
    expect(empty).toMatchObject({ themes: [], defaults: NO_DEFAULTS });
    expect(empty.builtInThemes.map(({ themeId }: { themeId: string }) => themeId)).toEqual([
      "",
      "ocean",
      "grove",
      "ember",
      "iris",
    ]);

    const css = ".sidebar { border-radius: 4px; }";
    const made = await add(owner, "acme", {
      variants: { dark: { accent: "#5eead4" } },
      syntax: { dark: { keyword: { color: "#5eead4", font_style: "italic" } } },
      css,
    });
    expect(made).toMatchObject({ themeId: "acme", label: "Acme", createdByUserId: owner.id });
    // Every role is filled in, in one notation.
    expect(made.definition.colors.accent).toMatch(/^oklch\(/u);
    const stock = getStandardThemeColors("light");
    expect(made.definition.colors).toMatchObject({ canvas: stock.canvas, text: stock.text });
    expect(made.definition.colors.messageAction).toBe(made.definition.colors.accent);
    expect(made.definition.css).toBe(css);

    const at = `${themesOf(owner)}/acme`;
    const renamed = (await done(admin.api("PATCH", at, { label: "Acme Teal" }))).json;
    expect(renamed).toMatchObject({ label: "Acme Teal", definition: made.definition });
    // The same again is no change.
    expect((await done(root.api("PATCH", at, { label: "Acme Teal" }))).json).toEqual(renamed);
    await done(root.api("PATCH", at, { definition }));

    const seen = await read(owner, viewer);
    expect(seen).toMatchObject({ orgId: owner.orgId, ...NO_DEFAULTS });
    expect(seen.themes).toEqual([
      { themeId: "acme", label: "Acme Teal", definition: expect.not.objectContaining({ css }) },
    ]);
    expect((await admin.api("DELETE", at)).status).toBe(204);
    expect((await admin.api("DELETE", at)).status).toBe(404);
    expect((await admin.api("PATCH", at, { label: "Gone" })).status).toBe(404);

    const logged = await rows(
      `select action, actor_user_id, metadata_json from cabricode_audit_logs
       where org_id = '${owner.orgId}' and action like 'org.theme_%' order by created_at`,
    );
    expect(logged.map(({ action, actor_user_id }) => [action, actor_user_id])).toEqual([
      ["org.theme_created", owner.id],
      ["org.theme_updated", admin.id],
      ["org.theme_updated", root.id],
      ["org.theme_deleted", admin.id],
    ]);
    expect(JSON.stringify(logged)).not.toMatch(/border-radius|oklch|0f766e/u);
  });

  it("are refused when they load files, run scripts, are too large, or make no sense", async () => {
    const who = await instance.cloud.signUp("Rhea");
    await add(who, "taken");
    const css = (text: string) => theme("bad", { css: text });
    const refused: Record<string, readonly [object, number]> = {
      "an import": [css('@import "https://evil.test/a.css";'), 400],
      "a remote url": [css(".a { background: url(https://evil.test/a.png); }"), 400],
      "a protocol-relative url": [css(".a { background: url('//evil.test/a.png'); }"), 400],
      "an escaped url": [css(".a { background: \\75 rl(https://evil.test/a.png); }"), 400],
      "an image set": [css('.a { background: image-set("https://evil.test/a.png" 1x); }'), 400],
      "a url kept in a variable": [css(".a { --x: url(https://evil.test/a.png); }"), 400],
      "an expression": [css(".a { width: expression(alert(1)); }"), 400],
      "an expression with a comment in it": [css(".a { width: expr/**/ession(alert(1)); }"), 400],
      "a script url": [css('.a { content: "javascript:alert(1)"; }'), 400],
      "CSS over the limit": [css(`.a { color: red; }${" ".repeat(64 * 1024)}`), 400],
      "CSS over the limit in bytes": [css(`/*${"é".repeat(40 * 1024)}*/`), 400],
      "an unknown color role": [theme("bad", { colors: { nope: "#fff" } }), 400],
      "a color that is none": [theme("bad", { colors: { accent: "url(x)" } }), 400],
      "a palette of thousands": [
        theme("bad", {
          colors: Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`c${i}`, "#fff"])),
        }),
        400,
      ],
      "a font nobody has": [
        theme("bad", { syntax: { light: { keyword: { font_style: "wavy" } } } }),
        400,
      ],
      "a field that is none": [{ ...theme("bad"), orgId: "other" }, 400],
      "an id with capitals": [theme("Bad"), 400],
      "an id that is too long": [theme("a".repeat(64)), 400],
      "an id in use": [theme("taken"), 409],
      ...Object.fromEntries(
        "light,dark,system,ocean,grove,ember,iris,stock,default"
          .split(",")
          .map((id) => [`the built-in id ${id}`, [theme(id), 400] as const]),
      ),
    };
    for (const [name, [body, status]] of Object.entries(refused)) {
      const reply = await who.api("POST", themesOf(who), body);
      expect([reply.status, reply.text.includes("evil.test")], name).toEqual([status, false]);
      if (status === 400 && "definition" in body && name !== "an id with capitals") {
        const { definition: changed, themeId } = body as ReturnType<typeof theme>;
        if (themeId !== "bad" || "orgId" in body) continue;
        const patched = await who.api("PATCH", `${themesOf(who)}/taken`, { definition: changed });
        expect(patched.status, `${name}, as a change`).toBe(400);
      }
    }
    const { themes } = await read(who, who);
    expect(themes).toHaveLength(1);
    // What stays on the page is fine, and so is the longest id.
    await add(who, "a".repeat(63), {
      css: ".a { mask: url(#m); background: url(data:image/png,x); }",
    });
  });

  it("stop at twenty", async () => {
    const who = await instance.cloud.signUp("Twyla");
    for (let index = 0; index < 20; index += 1) await add(who, `t${index}`);
    expect((await who.api("POST", themesOf(who), theme("t20"))).status).toBe(409);
  });
});

describe("an org's workspace defaults", () => {
  it("say when each was set, so that everyone applies it once more", async () => {
    const who = await instance.cloud.signUp("Dora");
    await add(who, "acme");
    const first = await set(who, { defaultThemeId: "acme", defaultAppearance: "dark" });
    expect(first).toEqual({
      ...NO_DEFAULTS,
      defaultThemeId: "acme",
      defaultThemeSetAt: expect.any(String),
      defaultAppearance: "dark",
      defaultAppearanceSetAt: expect.any(String),
    });
    // The same again, or something else, moves no time.
    expect(await set(who, { defaultThemeId: "acme" })).toEqual(first);
    const models = await set(who, {
      recommendedModels: ["opus", "opus", "codex/gpt"],
      hiddenModels: ["old"],
      defaultProvider: "claudeAgent",
      defaultModel: "opus",
    });
    expect(models).toEqual({
      ...first,
      recommendedModels: ["opus", "codex/gpt"],
      hiddenModels: ["old"],
      defaultProvider: "claudeAgent",
      defaultModel: "opus",
    });
    const times = [first.defaultThemeSetAt];
    for (const change of [
      { reassertDefaultTheme: true },
      { reassertDefaultTheme: true },
      { themeLocked: true },
      { themeLocked: false },
      { defaultThemeId: "" },
      { defaultThemeId: "ocean" },
    ]) {
      const next = await set(who, change);
      expect(next.defaultAppearanceSetAt).toBe(first.defaultAppearanceSetAt);
      times.push(next.defaultThemeSetAt);
    }
    expect(new Set(times).size).toBe(times.length);
    expect(times.toSorted()).toEqual(times);

    const [entry] = await instance.audit("org.workspace_defaults_updated");
    expect(entry).toMatchObject({
      orgId: who.orgId,
      actorUserId: who.id,
      metadata: { defaultThemeId: { from: "", to: "ocean" } },
    });
  });

  it("go together", async () => {
    const who = await instance.cloud.signUp("Gwen");
    await add(who, "acme");
    const attempt = async (change: object) =>
      (await who.api("PATCH", defaultsOf(who), change)).status;
    for (const change of [
      { themeLocked: true },
      { reassertDefaultTheme: true },
      { defaultThemeId: "nope" },
      { defaultThemeId: "light" },
      { defaultAppearance: "sepia" },
      { defaultSidebarRowLayout: { nowhere: ["title"] } },
      { defaultModel: "opus" },
      { defaultProvider: "claudeAgent", defaultModel: "opus", hiddenModels: ["claudeAgent/opus"] },
      { recommendedModels: ["opus"], hiddenModels: ["opus"] },
      { recommendedModels: Array.from({ length: 101 }, (_, index) => `m${index}`) },
      { hiddenModels: Array.from({ length: 201 }, (_, index) => `m${index}`) },
      { orgId: "other" },
    ]) {
      expect(await attempt(change), JSON.stringify(change)).toBe(400);
    }
    expect(await read(who, who)).toMatchObject(NO_DEFAULTS);

    // The default theme is not lost by accident.
    await set(who, { defaultThemeId: "acme", themeLocked: true });
    expect((await who.api("DELETE", `${themesOf(who)}/acme`)).status).toBe(409);
    expect(await attempt({ defaultThemeId: null })).toBe(400);
    await set(who, { defaultThemeId: null, themeLocked: false });
    expect((await who.api("DELETE", `${themesOf(who)}/acme`)).status).toBe(204);
  });

  it("are read by every member, their API keys and the org's machines, and by nobody else", async () => {
    const { cloud, root } = instance;
    const [member, stranger] = [await cloud.signUp("Mia"), await cloud.signUp("Sam")];
    await cloud.join(owner, member, "member");
    const path = `/v1/orgs/${owner.orgId}/workspace-defaults`;
    const { key } = (await done(member.auth("POST", "/api/auth/api-key/create", { name: "ci" })))
      .json;
    const { environmentCredential } = await cloud.link(owner, makeMachine());
    const statusOf = async (credential: string, at = path) =>
      (await cloud.client({ authorization: `Bearer ${credential}` })("GET", at)).status;
    expect((await member.api("GET", path)).status).toBe(200);
    expect(await statusOf(key)).toBe(200);
    expect(await statusOf(environmentCredential)).toBe(200);
    expect((await stranger.api("GET", path)).status).toBe(404);
    expect(
      await statusOf(environmentCredential, `/v1/orgs/${stranger.orgId}/workspace-defaults`),
    ).toBe(404);
    expect((await cloud.client()("GET", path)).status).toBe(401);

    // While the org is suspended nobody reads them, and nobody changes a thing.
    await add(owner, "acme");
    await done(root.api("POST", `/v1/admin/orgs/${owner.orgId}/suspend`, {}));
    const orgsRead = (await member.api("GET", `/v1/orgs/${owner.orgId}/shared-threads`)).status;
    expect((await member.api("GET", path)).status).toBe(orgsRead);
    expect(orgsRead).toBeGreaterThanOrEqual(403);
    expect(await statusOf(environmentCredential)).toBeGreaterThanOrEqual(401);
    const attempts: ReadonlyArray<readonly [string, string, object?]> = [
      ["POST", themesOf(owner), theme("late")],
      ["PATCH", `${themesOf(owner)}/acme`, { label: "Late" }],
      ["DELETE", `${themesOf(owner)}/acme`],
      ["PATCH", defaultsOf(owner), { defaultAppearance: "dark" }],
    ];
    for (const [method, at, body] of attempts) {
      expect((await root.api(method, at, body)).status, `${method} ${at}`).toBe(409);
      expect((await owner.api(method, at, body)).status, `${method} ${at}`).toBeGreaterThanOrEqual(
        403,
      );
    }
    await done(root.api("POST", `/v1/admin/orgs/${owner.orgId}/unsuspend`));
    expect(await read(owner, member)).toMatchObject({
      defaultAppearance: null,
      themes: [{ label: "Acme" }],
    });
  });
});

describe.skipIf(SERVER === "")("on a real PostgreSQL", () => {
  it("migrates a new database and one that is in use, and takes no invalid row", async () => {
    const [fresh, used] = await Promise.all([
      createDatabase(SERVER),
      createDatabase(SERVER, THEMES_MIGRATION),
    ]);
    const org = `
      insert into "user" (id, name, email) values ('u1', 'Olive', 'olive@example.com');
      insert into organization (id, name, slug, created_at) values ('o1', 'Acme', 'acme', now());
      insert into cabricode_org_settings (org_id, max_share_link_days) values ('o1', 7);
    `;
    await used.db.execute(org);
    await Promise.all([fresh.upgrade(), used.upgrade()]);
    await used.upgrade();
    await fresh.db.execute(org);
    const insert = (org: string, themeId: string) =>
      `insert into cabricode_org_themes (org_id, theme_id, label, definition_json, created_by_user_id)
       values ('${org}', '${themeId}', 'Acme', '{}', 'u1')`;
    for (const { db } of [fresh, used]) {
      const rows = async (query: string) =>
        ((await db.execute(query)) as unknown as { rows: Array<Record<string, any>> }).rows;
      expect(await rows("select * from cabricode_org_settings")).toMatchObject([
        {
          max_share_link_days: 7,
          default_theme_id: null,
          theme_locked: false,
          recommended_models_json: "[]",
          hidden_models_json: "[]",
        },
      ]);
      await db.execute(insert("o1", "acme"));
      for (const [orgId, themeId] of [
        ["o1", "acme"],
        ["o1", "ocean"],
        ["o1", "Acme"],
        ["o1", "a".repeat(64)],
        ["o2", "acme"],
      ] as const) {
        await expect(db.execute(insert(orgId, themeId)), themeId).rejects.toThrow();
      }
      for (const change of [
        "theme_locked = true",
        "default_appearance = 'sepia'",
        "default_model = 'opus'",
      ]) {
        await expect(
          db.execute(`update cabricode_org_settings set ${change}`),
          change,
        ).rejects.toThrow();
      }
      await db.execute(`delete from "user" where id = 'u1'`);
      expect(await rows("select created_by_user_id from cabricode_org_themes")).toEqual([
        { created_by_user_id: null },
      ]);
      await db.execute("delete from organization where id = 'o1'");
      expect(await rows("select * from cabricode_org_themes")).toEqual([]);
    }
    await Promise.all([fresh.drop(), used.drop()]);
  });

  it("never points at a theme that is gone, and moves its time forward, without a deadlock", async () => {
    const database = await createDatabase(SERVER);
    await database.upgrade();
    const { cloud, root, rows } = await startInstance({}, database.db);
    const boss = await cloud.signUp("Olive");
    const admin = await cloud.signUp("Adam");
    await cloud.join(boss, admin, "admin");
    const org = `/v1/admin/orgs/${boss.orgId}`;
    const managers = [boss, admin, root];
    const statusesOf = (count: number, call: (by: CloudUser, index: number) => Promise<number>) =>
      Promise.all(Array.from({ length: count }, (_, index) => call(managers[index % 3]!, index)));
    const send = async (by: CloudUser, method: string, path: string, body?: object) =>
      (await by.api(method, `${org}${path}`, body)).status;

    const created = await statusesOf(24, (by) => send(by, "POST", "/themes", theme("wanted")));
    expect(created.toSorted()).toEqual([200, ...Array.from({ length: 23 }, () => 409)]);
    // Room for nineteen more.
    const many = await statusesOf(30, (by, index) =>
      send(by, "POST", "/themes", theme(`t${index}`)),
    );
    expect(many.filter((status) => status === 200)).toHaveLength(19);

    const mixed = await statusesOf(140, (by, index) => {
      const themeId = `t${index % 4}`;
      switch (index % 7) {
        case 0:
          return send(by, "PATCH", "/workspace-defaults", { defaultThemeId: themeId });
        case 1:
          return send(by, "DELETE", `/themes/${themeId}`);
        case 2:
          return send(by, "POST", "/themes", theme(themeId));
        case 3:
          return send(by, "PATCH", "/settings", { maxShareLinkDays: index % 2 === 0 ? 7 : 30 });
        case 4:
          return send(by, "PATCH", `/themes/${themeId}`, { label: `Label ${index}` });
        case 5:
          return send(root, "POST", index % 2 === 0 ? "/suspend" : "/unsuspend", {});
        default:
          return send(by, "GET", "/themes");
      }
    });
    expect(mixed.filter((status) => status >= 500)).toEqual([]);
    await root.api("POST", `${org}/unsuspend`);
    expect(
      await rows(`
        select s.default_theme_id from cabricode_org_settings s
        left join cabricode_org_themes t on t.org_id = s.org_id and t.theme_id = s.default_theme_id
        where s.default_theme_id is not null and t.id is null`),
    ).toEqual([]);

    await done(root.api("PATCH", defaultsOf(boss), { defaultThemeId: "wanted" }));
    const replies = await Promise.all(
      Array.from({ length: 30 }, (_, index) =>
        managers[index % 3]!.api("PATCH", defaultsOf(boss), { reassertDefaultTheme: true }),
      ),
    );
    expect(new Set(replies.map(({ json }) => json.defaultThemeSetAt)).size).toBe(30);
    await cloud.stop();
    expect(await database.drop()).toBe(0);
  });
});
