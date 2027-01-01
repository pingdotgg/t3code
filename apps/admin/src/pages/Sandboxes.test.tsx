import { asOrgAdmin, AT, buttonTag, fakeCloud, formOf, openPage } from "../testkit/admin";

import { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import * as DateTime from "effect/DateTime";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import {
  forceStopSandbox,
  SandboxInstances,
  timeLeft,
} from "../components/sandboxes/SandboxInstances";
import { SandboxTemplateFields } from "../components/sandboxes/SandboxTemplateFields";
import {
  createSandboxTemplate,
  deleteSandboxTemplate,
  rotateSandboxSecret,
  updateSandboxTemplate,
} from "../components/sandboxes/SandboxTemplates";
import { SandboxesPage } from "./Sandboxes";

const orgId = CabriCodeOrgId.make("org_acme");
const TEMPLATES = "/v1/admin/orgs/org_acme/sandbox-templates";
const SANDBOXES = "/v1/admin/sandboxes";
const org = (id: string, name: string, suspendedAt: string | null = null) => ({
  id,
  name,
  slug: id,
  createdAt: AT,
  memberCount: 1,
  environmentCount: 0,
  suspendedAt,
  suspendedReason: null,
});
const template = {
  id: "tpl_1",
  orgId,
  name: "Node 24",
  slug: "node-24",
  description: "For the web app",
  driver: "webhook",
  provisionerUrl: "https://sandboxes.example.test/hook?key=in-the-url",
  config: {
    image: "node:24",
    cpuCores: 2,
    idleTimeoutMinutes: 30,
    maxLifetimeMinutes: 240,
    allowedRepos: ["https://github.com/acme"],
    envDefaults: { CI: "1", OPTIONS: "--a=b" },
  },
  maxConcurrentPerUser: 3,
  maxConcurrentPerOrg: 12,
  defaultGrantAccessLevel: "operate",
  enabled: true,
  createdByUserId: "user_ada",
  createdAt: AT,
  updatedAt: AT,
} as const;
const sandbox = {
  id: "sbx_1",
  orgId,
  templateId: "tpl_1",
  templateName: "Node 24",
  requestedByUserId: "user_mia",
  requestedByName: "Mia",
  requestedByEmail: "mia@example.test",
  label: "Fix the login",
  repoUrl: "https://github.com/acme/web",
  branch: "main",
  environmentId: "env_1",
  externalId: "box-1",
  status: "running",
  idleExpiresAt: "2100-01-01T00:00:00.000Z",
  maxExpiresAt: "2100-01-02T00:00:00.000Z",
  lastActivityAt: AT,
  errorMessage: null as string | null,
  stoppedAt: null as string | null,
  createdAt: AT,
  updatedAt: AT,
};
const one = (suspendedAt: string | null = null) => ({
  ...asOrgAdmin,
  "GET /v1/admin/orgs": () => Response.json({ orgs: [org("org_acme", "Acme", suspendedAt)] }),
  [`GET ${TEMPLATES}`]: () => Response.json({ templates: [template] }),
});

describe("the sandboxes page", () => {
  it("lists an organization's templates, and changes nothing while it is suspended", async () => {
    fakeCloud(one());
    const html = await (await openPage("/sandboxes", SandboxesPage)).html();
    for (const shown of ["Node 24", "node:24", "2 CPU", "30 min", "3 per person", "Enabled"]) {
      expect(html).toContain(shown);
    }
    expect(html).not.toContain("in-the-url");
    const actions = ["Edit Node 24", "Rotate the secret of Node 24", "Delete Node 24"];
    for (const action of actions) expect(buttonTag(html, action), action).toBeDefined();

    fakeCloud(one(AT));
    const suspended = await (await openPage("/sandboxes", SandboxesPage)).html();
    expect(suspended).toContain("templates are read-only");
    for (const action of actions) expect(buttonTag(suspended, action), action).toBeUndefined();
    expect(suspended).not.toContain("Create template");
  });

  it("asks which organization when there are several", async () => {
    const cloud = fakeCloud({
      ...asOrgAdmin,
      "GET /v1/admin/orgs": () =>
        Response.json({ orgs: [org("org_acme", "Acme"), org("org_globex", "Globex")] }),
    });
    const html = await (await openPage("/sandboxes", SandboxesPage)).html();
    expect(html).toContain("Select an organization");
    expect(cloud.to(`GET ${TEMPLATES}`)).toHaveLength(0);
  });

  it("sends a template as typed, and leaves out what is empty", async () => {
    const at = `${TEMPLATES}/tpl_1`;
    const signed = () => Response.json({ template, signingSecret: "sbxsec_once" });
    const cloud = fakeCloud({
      [`POST ${TEMPLATES}`]: signed,
      [`PATCH ${at}`]: () => Response.json(template),
      [`POST ${at}/rotate-secret`]: signed,
      [`DELETE ${at}`]: () => Response.json({ deleted: true }),
    });
    const typed = {
      name: " Node 24 ",
      slug: "node-24",
      description: "",
      provisionerUrl: "https://sandboxes.example.test/hook",
      image: "",
      cpuCores: "0.5",
      memoryGb: "",
      diskGb: "",
      region: "",
      idleTimeoutMinutes: "30",
      maxLifetimeMinutes: "240",
      allowedRepos: "https://github.com/acme\n\n",
      envDefaults: "CI=1\nOPTIONS = --a=b",
      persistentUserVolume: "on",
      maxConcurrentPerUser: "3",
      maxConcurrentPerOrg: "12",
      defaultGrantAccessLevel: "connect",
      enabled: "on",
    };
    const sent = {
      name: "Node 24",
      slug: "node-24",
      description: "",
      provisionerUrl: "https://sandboxes.example.test/hook",
      config: {
        cpuCores: 0.5,
        idleTimeoutMinutes: 30,
        maxLifetimeMinutes: 240,
        allowedRepos: ["https://github.com/acme"],
        envDefaults: { CI: "1", OPTIONS: "--a=b" },
        persistentUserVolume: true,
        injectRequesterCredentials: false,
      },
      maxConcurrentPerUser: 3,
      maxConcurrentPerOrg: 12,
      defaultGrantAccessLevel: "connect",
      enabled: true,
    };
    expect(await createSandboxTemplate(orgId, formOf(typed))).toMatchObject({
      signingSecret: "sbxsec_once",
    });
    expect(cloud.to(`POST ${TEMPLATES}`)[0]?.body).toEqual({ ...sent, driver: "webhook" });
    await updateSandboxTemplate(template, formOf(typed));
    expect(cloud.to(`PATCH ${at}`)[0]?.body).toEqual(sent);
    expect((await rotateSandboxSecret(template)).signingSecret).toBe("sbxsec_once");
    await deleteSandboxTemplate(template);
    expect(cloud.to(`DELETE ${at}`)).toHaveLength(1);
    await expect(
      createSandboxTemplate(orgId, formOf({ ...typed, envDefaults: "CI" })),
    ).rejects.toThrow("NAME=value");
  });

  it("opens a template's form with what is saved", () => {
    const html = renderToString(<SandboxTemplateFields template={template} />);
    for (const value of ["node-24", "node:24", "https://github.com/acme", "OPTIONS=--a=b"]) {
      expect(html).toContain(value);
    }
  });

  it("opens with what a template says of files and keys, which are on unless it says no", () => {
    const checked = (config: object) => {
      const fields = { ...template, config: { ...template.config, ...config } };
      const html = renderToString(<SandboxTemplateFields template={fields} />);
      return ["persistentUserVolume", "injectRequesterCredentials"].map((name) =>
        html.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`, "u"))![0].includes('checked=""'),
      );
    };
    expect(checked({})).toEqual([true, true]);
    expect(checked({ persistentUserVolume: false })).toEqual([false, true]);
    expect(checked({ injectRequesterCredentials: false })).toEqual([true, false]);
  });
});

describe("sandbox instances", () => {
  it("shows the active ones, and force-stops only what still runs", async () => {
    const cloud = fakeCloud({
      ...one(),
      [`GET ${SANDBOXES}`]: () =>
        Response.json({
          items: [
            sandbox,
            {
              ...sandbox,
              id: "sbx_2",
              label: "Half gone",
              status: "stopping",
              environmentId: null,
              errorMessage: "HTTP 503: later",
            },
          ],
          nextCursor: null,
        }),
      [`POST ${SANDBOXES}/sbx_1/stop`]: () =>
        Response.json({ ...sandbox, status: "stopped", stoppedAt: AT }),
    });
    const page = await openPage("/sandboxes", () => <SandboxInstances orgId={orgId} />);
    const html = await page.html();
    expect(cloud.to(`GET ${SANDBOXES}`)[0]?.query).toMatchObject({ orgId, status: "active" });
    for (const shown of [
      "Mia",
      "Running",
      "Unless extended",
      "env_1",
      "Stopping",
      "HTTP 503: later",
    ]) {
      expect(html).toContain(shown);
    }
    expect(buttonTag(html, "Force stop Fix the login")).toBeDefined();
    expect(buttonTag(html, "Force stop Half gone")).toBeUndefined();
    await page.mutate(() => forceStopSandbox("sbx_1"));
    expect(cloud.to(`POST ${SANDBOXES}/sbx_1/stop`)).toHaveLength(1);
  });

  it("counts down in whole minutes", () => {
    const now = Date.parse(AT);
    const left = (minutes: number) =>
      timeLeft(DateTime.formatIso(DateTime.makeUnsafe(now + minutes * 60_000)), now);
    expect([left(-1), left(0.2), left(59), left(61), left(1500)]).toEqual([
      "Any moment",
      "In 1 min",
      "In 59 min",
      "In 1 h 1 min",
      "In 1 d 1 h",
    ]);
  });
});
