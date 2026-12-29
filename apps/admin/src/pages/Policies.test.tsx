import {
  asOrgAdmin,
  asSuperadmin,
  AT,
  buttonTag,
  fakeCloud,
  formOf,
  openPage,
  refusal,
} from "../testkit/admin";

import { CabriCodeOrgPolicyState } from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  createMcpServer,
  deleteMcpServer,
  McpCatalog,
  syncMcpPolicy,
  updateMcpServer,
} from "../components/policies/McpCatalog";
import { mcpServerOf } from "../components/policies/McpServerFields";
import { deletePolicy, putPolicy } from "../components/policies/PolicyEditor";
import { PolicyKeys, revokeKey, rotateKey } from "../components/policies/PolicyKeys";
import { draftOf, EMPTY_PIN, readDraft } from "../lib/policyDraft";
import { PoliciesPage } from "./Policies";

const orgId = CabriCodeOrgId.make("org_acme");
const PATH = "/v1/admin/orgs/org_acme/policy";
const org = (id: string, suspendedAt: string | null = null) => ({
  id,
  name: id,
  slug: id,
  createdAt: AT,
  memberCount: 1,
  environmentCount: 0,
  suspendedAt,
  suspendedReason: null,
});
const orgs = (...all: ReadonlyArray<ReturnType<typeof org>>) => ({
  "GET /v1/admin/orgs": () => Response.json({ orgs: all }),
});

const FULL = Schema.decodeSync(ManagedPolicyDocument)({
  schemaVersion: 1,
  organization: "Acme",
  supportUrl: "https://it.example.com",
  settings: { enableAgentBrowserAccess: { value: false, locked: true } },
  limits: {
    maxRuntimeMode: "auto",
    clients: ["desktop"],
    connect: false,
    mcpGateway: false,
    providers: {
      allowedDrivers: ["codex", "claudeAgent"],
      instances: {
        codex: { locked: false, binaryPath: "/opt/codex", launchArgs: "--search" },
        claudeAgent: { locked: true, environment: [{ name: "HTTP_PROXY", value: "" }] },
      },
    },
    updates: { mode: "off", feedUrl: "https://updates.example.com", allowNightly: false },
  },
});
const key = (id: string, status: string) => ({
  id,
  status,
  publicKeyPem: `pem of ${id}`,
  keyFingerprint: `print-${id}`,
  createdAt: AT,
  retiredAt: status === "active" ? null : AT,
  revokedAt: status === "revoked" ? AT : null,
});
const keys = [key("new", "active"), key("old", "retiring"), key("gone", "revoked")];
const state = {
  policy: { document: FULL, fingerprint: "0123456789ab", version: 7, updatedAt: AT },
  policyUrl: "https://cloud.example.test/v1/policies/acme/policy.jwt",
  keys,
};
const nothing = { ...state, policy: null, keys: [] };
const bootstrap = {
  policyUrl: state.policyUrl,
  publicKeys: ["pem of new"],
  policyJson: '{"pointer":"100% <json>"}',
  macosMobileconfig: "<plist/>",
  windowsReg: "Windows Registry Editor",
};
const decodeState = Schema.decodeUnknownSync(CabriCodeOrgPolicyState);

describe("a policy's form", () => {
  const empty = draftOf(undefined, "Acme");

  it("gives back every rule it was opened with, and none it was not", () => {
    expect(Result.getOrThrow(readDraft(draftOf(FULL, "Other")))).toEqual(FULL);
    expect(Result.getOrThrow(readDraft(empty))).toEqual({ schemaVersion: 1, organization: "Acme" });
  });

  it("tells every provider there is from every provider there will be", () => {
    const draft = { ...empty, anyProvider: false };
    expect(Result.getOrThrow(readDraft(draft)).limits?.providers?.allowedDrivers).toEqual(
      draft.allowedDrivers,
    );
  });

  it.each([
    [{ clients: [] }, "Allow at least one kind of client."],
    [{ anyProvider: false, allowedDrivers: [] }, "Allow at least one provider."],
    [{ settings: "{" }, "The settings are not valid JSON"],
    [{ settings: "0" }, "settings"],
    [{ settings: '{ "a": { "value": 1, "locked": true, "lock": true } }' }, "lock"],
    [{ organization: " " }, "organization"],
    [{ feedUrl: "http://updates.example.com" }, "an https URL"],
    [
      { pins: { codex: { ...EMPTY_PIN, environment: [{ id: 0, name: "1A", value: "" }] } } },
      "environment",
    ],
  ])("is not published with %j", (change, reason) => {
    const result = readDraft({ ...empty, ...change });
    expect(Result.isFailure(result) && result.failure).toContain(reason);
  });
});

describe("the policies page", () => {
  it("asks for an organization only of someone who manages several", async () => {
    const cloud = fakeCloud({ ...asSuperadmin, ...orgs(org("org_acme"), org("org_other")) });
    expect(await (await openPage("/policies", PoliciesPage)).html()).toContain(
      "Select an organization to manage its policy.",
    );
    expect(cloud.to(`GET ${PATH}`)).toEqual([]);
    fakeCloud({
      ...asOrgAdmin,
      ...orgs(org("org_acme")),
      [`GET ${PATH}`]: () => Response.json(nothing),
    });
    const html = await (await openPage("/policies", PoliciesPage)).html();
    expect(html).toContain("Not published");
    expect(html).toContain('value="org_acme"');
    expect(html).not.toContain("Remove policy");
  });

  it("shows what is published, and changes nothing of a suspended organization", async () => {
    const open = (suspendedAt: string | null) => {
      fakeCloud({
        ...asSuperadmin,
        ...orgs(org("org_acme", suspendedAt), org("org_other")),
        [`GET ${PATH}`]: () => Response.json(state),
      });
      return openPage("/policies?org=org_acme", PoliciesPage).then((page) => page.html());
    };
    const html = await open(null);
    for (const shown of ["Version 7", "0123456789ab", "/opt/codex", "HTTP_PROXY"]) {
      expect(html).toContain(shown);
    }
    expect(buttonTag(html, "Remove policy")).toBeDefined();
    const suspended = await open(AT);
    expect(suspended).toContain("This organization is suspended");
    expect(suspended).toMatch(/<fieldset disabled/u);
    expect(suspended).not.toContain("Save &amp; publish");
    expect(buttonTag(suspended, "Remove policy")).toBeUndefined();
  });

  it("sends each change to the organization's own policy", async () => {
    const answer = () => Response.json(state);
    const cloud = fakeCloud({
      ...asOrgAdmin,
      [`PUT ${PATH}`]: answer,
      [`DELETE ${PATH}`]: answer,
      [`POST ${PATH}/keys/rotate`]: answer,
      [`DELETE ${PATH}/keys/old`]: () =>
        refusal("CabriCodeConflictError", 409, "This key is already revoked."),
    });
    await putPolicy(orgId, FULL);
    await deletePolicy(orgId);
    await rotateKey(orgId);
    await expect(revokeKey(orgId, "old")).rejects.toThrow("already revoked");
    expect(cloud.to(`PUT ${PATH}`)).toMatchObject([{ body: { document: FULL } }]);
  });
});

describe("signing keys", () => {
  const open = (current: object, readOnly = false) =>
    openPage("/policies", () => (
      <PolicyKeys orgId={orgId} state={decodeState(current)} readOnly={readOnly} />
    )).then((page) => page.html());

  it("can be revoked while retiring, and only then", async () => {
    fakeCloud({ ...asOrgAdmin, [`GET ${PATH}/bootstrap`]: () => Response.json(bootstrap) });
    const html = await open(state);
    for (const label of ["Active", "Retiring", "Revoked"]) expect(html).toContain(label);
    expect(buttonTag(html, "Rotate signing key")).toBeDefined();
    expect(html.match(/aria-label="Revoke key [^"]*"/gu)).toEqual([
      'aria-label="Revoke key print-old"',
    ]);
    expect(html).toContain(`download="policy.json"`);
    expect(html).toContain(encodeURIComponent(bootstrap.policyJson));
    const suspended = await open(state, true);
    expect(suspended).not.toContain("Revoke key");
    expect(buttonTag(suspended, "Rotate signing key")).toBeUndefined();
  });

  it("come before the files that name them", async () => {
    const cloud = fakeCloud(asOrgAdmin);
    const html = await open(nothing);
    expect(buttonTag(html, "Create signing key")).toBeDefined();
    expect(html).not.toContain("MDM bootstrap");
    expect(cloud.to(`GET ${PATH}/bootstrap`)).toEqual([]);
  });
});

describe("the MCP catalog", () => {
  const MCP = "/v1/admin/orgs/org_acme/mcp-servers";
  const server = (name: string, change: object = {}) => ({
    id: `id-${name}`,
    orgId,
    name,
    config: {
      transport: "http",
      url: "https://mcp.example.com/mcp",
      headers: [{ name: "Authorization", value: "Bearer ${TOKEN}" }],
    },
    policyMode: "approved",
    description: null,
    enabled: true,
    createdByUserId: null,
    createdAt: AT,
    updatedAt: AT,
    ...change,
  });
  const stdio = { transport: "stdio", command: "npx", args: ["-y", "a b"], env: [] };
  const catalog = {
    mcpPolicyMode: "allowlist",
    servers: [
      server("github", { policyMode: "required", description: "Code" }),
      server("tracker", { config: stdio, policyMode: "blocked", enabled: false }),
    ],
    compiledSettingPath: "mcpServers",
    compiledSettings: { mcpServers: { value: { compiled: true }, locked: true } },
    inSyncWithPolicy: false,
  };
  const open = async (state: object, readOnly = false) => {
    fakeCloud({ ...asOrgAdmin, [`GET ${MCP}`]: () => Response.json(state) });
    const page = await openPage("/policies", () => (
      <McpCatalog orgId={orgId} readOnly={readOnly} />
    ));
    return page.html();
  };
  const publish = (html: string) =>
    html.match(/<button[^>]*>(?=Sync &amp; publish to policy)/u)?.[0];

  it("shows its servers, and what publishing them writes", async () => {
    const html = await open(catalog);
    for (const shown of [
      "Unpublished MCP changes",
      "https://mcp.example.com/mcp",
      "npx -y a b",
      "Required",
      "Blocked",
      "Disabled",
      "&quot;compiled&quot;: true",
    ]) {
      expect(html).toContain(shown);
    }
    expect(html.match(/<input[^>]*value="allowlist"[^>]*>/u)?.[0]).toContain("checked");
    expect(publish(html)).not.toContain("disabled=");
    const synced = await open({ ...catalog, servers: [], inSyncWithPolicy: true });
    expect(synced).toContain("In sync with published policy");
    expect(synced).toContain("the allowlist permits none at all");
    expect(publish(synced)).toContain("disabled=");
  });

  it("changes nothing of a suspended organization", async () => {
    const html = await open(catalog, true);
    expect(html).toMatch(/<fieldset disabled/u);
    expect(publish(html)).toBeUndefined();
    expect(html).not.toContain("Add MCP server");
    expect(buttonTag(html, "Edit github")).toBeUndefined();
    expect(buttonTag(html, "Delete github")).toBeUndefined();
  });

  it("reads each transport from its own fields", () => {
    const form = { name: " github ", policyMode: "required", description: " ", enabled: "on" };
    expect(
      mcpServerOf(
        formOf({
          ...form,
          transport: "http",
          url: " https://mcp.example.com/ ",
          variableName: ["X-A ", "X-B"],
          variableValue: [" kept ", ""],
        }),
      ),
    ).toEqual({
      name: "github",
      policyMode: "required",
      description: null,
      enabled: true,
      config: {
        transport: "http",
        url: "https://mcp.example.com/",
        headers: [
          { name: "X-A", value: " kept " },
          { name: "X-B", value: "" },
        ],
      },
    });
    const { enabled: _, ...off } = form;
    expect(
      mcpServerOf(
        formOf({ ...off, transport: "stdio", command: "npx", args: "-y\r\n\n--name=a b\n" }),
      ),
    ).toMatchObject({
      enabled: false,
      config: { transport: "stdio", command: "npx", args: ["-y", "--name=a b"], env: [] },
    });
  });

  it("sends each change to the organization's own catalog", async () => {
    const saved = server("github");
    const cloud = fakeCloud({
      ...asOrgAdmin,
      [`POST ${MCP}`]: () => refusal("CabriCodeConflictError", 409, "The name is taken."),
      [`PATCH ${MCP}/id-github`]: () => Response.json(saved),
      [`DELETE ${MCP}/id-github`]: () => new Response(null, { status: 204 }),
      [`POST ${MCP}/sync-policy`]: () =>
        Response.json({ fingerprint: "0123456789ab", version: 2, updatedAt: AT }),
    });
    const input = mcpServerOf(
      formOf({ name: "github", transport: "http", url: "https://mcp.example.com/" }),
    );
    await expect(createMcpServer(orgId, input)).rejects.toThrow("The name is taken.");
    await updateMcpServer(orgId, "id-github", input);
    await deleteMcpServer(orgId, "id-github");
    expect(await syncMcpPolicy(orgId)).toMatchObject({ version: 2 });
    expect(cloud.to(`PATCH ${MCP}/id-github`)).toMatchObject([{ body: input }]);
  });
});
