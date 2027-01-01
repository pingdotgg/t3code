import {
  ADA,
  asOrgAdmin,
  asSuperadmin,
  AT,
  buttonTag,
  fakeCloud,
  formOf,
  openPage,
  refusal,
} from "../testkit/admin";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { CABRICODE_AUDIT_EXPORT_TRUNCATED_HEADER as TRUNCATED } from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { CopyLink } from "../components/CopyLink";
import { createGrant, durationOptions, GrantsPanel, revokeGrant } from "../components/GrantsPanel";
import { OrgSettingsPanel, updateOrgSettings } from "../components/OrgSettingsPanel";
import { QueryState } from "../components/QueryState";
import {
  addTeamMember,
  createTeam,
  deleteTeam,
  removeTeamMember,
  setTeamRole,
  TeamMembers,
  TeamsPanel,
  updateTeam,
} from "../components/TeamsPanel";
import { SessionView } from "../components/SessionGate";
import { inviteLink } from "../lib/inviteLink";
import { fromLocalInput, toLocalInput } from "../lib/localDateTime";
import { auditLogsQuery } from "../lib/queries";
import { AuditLogsPage, exportAuditLogs } from "./AuditLogs";
import { EnvironmentsPage } from "./Environments";
import { Members, OrganizationsPage, suspendOrg, unsuspendOrg } from "./Organizations";
import { revokeSharedThread, SharedThreadsPage } from "./SharedThreads";
import { createUser, deleteUser, resetMfa, resetPassword, UsersPage } from "./Users";

const orgId = CabriCodeOrgId.make("org_acme");
const settings = {
  allowPublicShareLinks: true,
  maxShareLinkDays: null,
  mcpPolicyMode: "unrestricted",
  defaultGrantMaxHours: null,
  allowMemberApiKeys: true,
  usageReportingEnabled: false,
  allowGuestLinks: true,
  maxGuestLinksPerEnv: null,
  maxGuestLinkHours: null,
  maxGuestPermission: "prompt",
  requireMfaForPasswordUsers: false,
  sessionMaxAgeDays: null,
  enforceSandboxOnlySharing: false,
  updatedAt: null,
};
const member = (name: string, role: string, banned = false) => ({
  id: `member_${name}`,
  userId: `user_${name}`,
  email: `${name}@example.test`,
  name,
  banned,
  role,
  joinedAt: AT,
});

describe("who gets in", () => {
  const visit = (error: { readonly status: number } | null) =>
    renderToString(
      <SessionView session={{ data: null, error, isPending: false, refetch: () => {} }}>
        The dashboard
      </SessionView>,
    );

  it("asks a visitor to sign in", () => {
    const html = visit(null);
    expect(html).toContain('type="password"');
    expect(html).toContain("unofficial fork");
    expect(html).not.toContain("The dashboard");
  });

  it("does not mistake a server that is down for a visitor", () => {
    const html = visit({ status: 503 });
    expect(html).toContain("Try again");
    expect(html).not.toContain('type="password"');
    expect(html).not.toContain("The dashboard");
  });

  it("tells someone who administers nothing so, and shows no page", async () => {
    fakeCloud({
      "GET /v1/admin/overview": () =>
        refusal("CabriCodeForbiddenError", 403, "Only administrators can use this."),
    });
    const html = await (await openPage("/environments", EnvironmentsPage)).html();
    expect(html).toContain("Access denied");
    expect(html).toContain(ADA.email);
    expect(html).toContain("Sign out");
    expect(html).not.toContain("<table");
  });

  it("keeps users from an org admin, in the navigation and at the address", async () => {
    const cloud = fakeCloud(asOrgAdmin);
    const html = await (await openPage("/users", UsersPage)).html();
    expect(html).toContain("Org Admin");
    expect(html).not.toContain('href="/users"');
    expect(html).toContain("Only a superadmin can manage accounts.");
    expect(cloud.to("GET /v1/admin/users")).toEqual([]);
  });
});

it("announces that a page is loading, and hides its placeholder rows from screen readers", () => {
  const html = renderToString(
    <QueryState query={{ data: undefined, error: null, refetch: () => {} }}>
      {() => "Rows"}
    </QueryState>,
  );
  expect(html).toMatch(/<span role="status"[^>]*>Loading…<\/span><div aria-hidden="true"/u);
  expect(html).not.toContain("Rows");
});

it("grants access, replaces nothing it was not told to, and revokes it", async () => {
  const environment = { orgId, environmentId: EnvironmentId.make("env_1") };
  const path = "/v1/admin/orgs/org_acme/environments/env_1/grants";
  let grants: ReadonlyArray<Record<string, unknown>> = [];
  const cloud = fakeCloud({
    ...asSuperadmin,
    "GET /v1/admin/orgs/org_acme/members": () =>
      Response.json({ members: [member("grace", "member")] }),
    "GET /v1/admin/orgs/org_acme/teams": () => Response.json({ teams: [] }),
    "GET /v1/admin/orgs/org_acme/settings": () => Response.json(settings),
    [`GET ${path}`]: () => Response.json({ grants }),
    [`POST ${path}`]: ({ body }) => {
      const { expiresInHours, ...input } = body as { expiresInHours: number | null };
      const grant = {
        ...input,
        expiresAt: expiresInHours === null ? null : "2026-12-27T12:00:00.000Z",
        id: "grant_1",
        environmentId: "env_1",
        grantedByUserId: ADA.id,
        createdAt: AT,
      };
      grants = [grant];
      return Response.json(grant);
    },
    [`DELETE ${path}/grant_1`]: () => {
      grants = [];
      return new Response(null, { status: 204 });
    },
  });
  const page = await openPage("/environments", () => <GrantsPanel environment={environment} />);
  expect(await page.html()).toContain("Only its owner can reach it.");
  expect(await page.html()).toContain("Connect is read-only");
  expect(await page.html()).toContain("ends open connections immediately");

  const input = {
    subjectType: "user",
    subjectId: "user_grace",
    accessLevel: "operate",
    expiresInHours: 2,
  } as const;
  await page.mutate(() => createGrant(environment, input));
  expect(cloud.to(`POST ${path}`)).toMatchObject([{ body: input, authorization: "Bearer jwt" }]);
  const temporary = await page.html();
  expect(buttonTag(temporary, "Revoke access of grace@example.test")).toBeDefined();
  expect(temporary).toContain('dateTime="2026-12-27T12:00:00.000Z"');
  expect(temporary).not.toContain("Permanent");
  await page.mutate(() => createGrant(environment, { ...input, expiresInHours: null }));
  expect(await page.html()).toContain("Permanent");

  await page.mutate(() => revokeGrant(environment, "grant_1"));
  expect(await page.html()).toContain("Only its owner can reach it.");
});

it("offers read-only access alone under sandbox-only sharing", async () => {
  const environment = { orgId, environmentId: EnvironmentId.make("env_1") };
  const org = "/v1/admin/orgs/org_acme";
  const shown = async (enforceSandboxOnlySharing: boolean) => {
    fakeCloud({
      ...asOrgAdmin,
      [`GET ${org}/members`]: () => Response.json({ members: [] }),
      [`GET ${org}/teams`]: () => Response.json({ teams: [] }),
      [`GET ${org}/settings`]: () => Response.json({ ...settings, enforceSandboxOnlySharing }),
      [`GET ${org}/environments/env_1/grants`]: () => Response.json({ grants: [] }),
    });
    return (
      await openPage("/environments", () => <GrantsPanel environment={environment} />)
    ).html();
  };
  expect(await shown(true)).toContain("only Connect can be granted");
  expect(await shown(false)).not.toContain("only Connect can be granted");
});

it("names the team that a grant goes to", async () => {
  const environment = { orgId, environmentId: EnvironmentId.make("env_1") };
  const path = "/v1/admin/orgs/org_acme/environments/env_1/grants";
  const grant = {
    id: "grant_1",
    environmentId: "env_1",
    subjectType: "team",
    subjectId: "team_web",
    subjectLabel: "Web Platform",
    accessLevel: "operate",
    grantedByUserId: ADA.id,
    createdAt: AT,
    expiresAt: null,
  };
  fakeCloud({
    ...asSuperadmin,
    "GET /v1/admin/orgs/org_acme/members": () => Response.json({ members: [] }),
    "GET /v1/admin/orgs/org_acme/teams": () => Response.json({ teams: [] }),
    "GET /v1/admin/orgs/org_acme/settings": () => Response.json(settings),
    [`GET ${path}`]: () => Response.json({ grants: [grant] }),
  });
  const page = await openPage("/environments", () => <GrantsPanel environment={environment} />);
  const html = await page.html();
  expect(html).toMatch(/Web Platform<\/div><div[^>]*>Team</u);
  expect(html).not.toContain("team_web");
  expect(buttonTag(html, "Revoke access of Web Platform")).toBeDefined();
});

it("offers the durations that the organization allows", () => {
  const labels = (maxHours: number | null) => durationOptions(maxHours).map(({ label }) => label);
  expect(labels(null)).toEqual(["No expiry", "2 hours", "24 hours", "7 days", "30 days"]);
  expect(labels(24)).toEqual(["2 hours", "24 hours"]);
  expect(labels(36)).toEqual(["2 hours", "24 hours", "36 hours"]);
  expect(labels(1)).toEqual(["1 hour"]);
});

it("offers no action on a revoked environment", async () => {
  const environment = (id: string, revokedAt: string | null) => ({
    linkId: `link_${id}`,
    environmentId: id,
    label: id,
    orgId,
    orgName: "Acme",
    ownerUserId: ADA.id,
    ownerEmail: ADA.email,
    providerKind: "cabricode_tunnel",
    ownershipMode: "org",
    tunnelHostname: null,
    online: revokedAt === null,
    activeGrantCount: 0,
    linkedAt: AT,
    lastConnectedAt: null,
    revokedAt,
    policyCompliance: "drift",
    expectedPolicyFingerprint: "aaaaaaaaaaaa",
    serverVersion: "1.2.3",
    osPlatform: "linux",
    hostname: "build-1",
    policyFingerprint: "bbbbbbbbbbbb",
    policyOrganization: "Acme",
    activeProviders: ["codex"],
    lastHeartbeatAt: AT,
  });
  const cloud = fakeCloud({
    ...asSuperadmin,
    "GET /v1/admin/environments": () =>
      Response.json({ environments: [environment("live", null), environment("gone", AT)] }),
  });
  const page = await openPage(
    "/environments?org=org_acme&revoked=true&policy=drift&ownership=org",
    EnvironmentsPage,
  );
  const html = await page.html();
  expect(cloud.to("GET /v1/admin/environments")[0]?.query).toEqual({
    orgId: "org_acme",
    includeRevoked: "true",
    policyCompliance: "drift",
    ownershipMode: "org",
  });
  for (const text of ["build-1", "aaaaaaaaaaaa", "bbbbbbbbbbbb", "codex", "Org-owned"]) {
    expect(html).toContain(text);
  }
  expect(buttonTag(html, "Ownership of live")).toBeDefined();
  expect(buttonTag(html, "Ownership of gone")).toBeUndefined();
  expect(buttonTag(html, "Force unlink live")).toBeDefined();
  expect(buttonTag(html, "Force unlink gone")).toBeUndefined();
  expect(buttonTag(html, "Access grants of gone")).toBeUndefined();
  expect(html).toContain('href="/users?query=ada%40example.test"');
  expect(html).toContain('href="/audit-logs?org=org_acme&amp;targetType=environment"');
});

it("lists an org's shared threads and revokes one", async () => {
  const snapshot = (id: string, visibility: string) => ({
    id,
    orgId,
    environmentId: "env_1",
    threadId: "thread_1",
    title: `Thread ${id}`,
    projectTitle: "CabriCode",
    visibility,
    createdByUserId: ADA.id,
    createdByName: "Ada",
    createdAt: AT,
    expiresAt: visibility === "link" ? "2027-01-03T10:00:00.000Z" : null,
    revokedAt: null,
  });
  let items = [snapshot("s1", "link"), snapshot("s2", "org")];
  const cloud = fakeCloud({
    ...asOrgAdmin,
    "GET /v1/admin/shared-threads": () => Response.json({ items, nextCursor: null }),
    "DELETE /v1/admin/shared-threads/s1": () => {
      items = items.filter(({ id }) => id !== "s1");
      return new Response(null, { status: 204 });
    },
  });
  const page = await openPage("/shared-threads?org=org_acme", SharedThreadsPage);
  const html = await page.html();
  expect(cloud.to("GET /v1/admin/shared-threads")[0]?.query).toEqual({ orgId, limit: "50" });
  expect(html).toContain("Anyone with the link");
  expect(html).toContain("Never");
  expect(buttonTag(html, "Revoke Thread s1")).toBeDefined();

  await page.mutate(() => revokeSharedThread("s1"));
  const after = await page.html();
  expect(buttonTag(after, "Revoke Thread s1")).toBeUndefined();
  expect(buttonTag(after, "Revoke Thread s2")).toBeDefined();
});

describe("members", () => {
  const openMembers = async (adaRole: string) => {
    fakeCloud({
      ...asOrgAdmin,
      "GET /v1/admin/orgs/org_acme/members": () =>
        Response.json({ members: [member("ada", adaRole), member("olga", "owner")] }),
    });
    return (await openPage("/organizations", () => <Members orgId={orgId} />)).html();
  };

  it("keeps an org's admin away from its owners", async () => {
    expect(buttonTag(await openMembers("admin"), "Remove olga@example.test")).toContain(
      "disabled=",
    );
  });

  it("lets an owner manage another owner", async () => {
    expect(buttonTag(await openMembers("owner"), "Remove olga@example.test")).not.toContain(
      "disabled=",
    );
  });
});

describe("an organization's teams", () => {
  const path = "/v1/admin/orgs/org_acme/teams";
  const web = {
    id: "team_web",
    orgId,
    name: "Web Platform",
    slug: "web-platform",
    description: "Runs the site",
    memberCount: 1,
    createdAt: AT,
    updatedAt: AT,
  };
  const grace = {
    userId: "user_grace",
    email: "grace@example.test",
    name: "grace",
    banned: false,
    orgRole: "viewer",
    role: "lead",
    addedAt: AT,
  };
  const answers = {
    ...asOrgAdmin,
    [`GET ${path}`]: () => Response.json({ teams: [web] }),
    [`GET ${path}/team_web/members`]: () => Response.json({ members: [grace] }),
    "GET /v1/admin/orgs/org_acme/members": () =>
      Response.json({ members: [member("grace", "viewer"), member("linus", "member")] }),
  };

  it("are listed with what each one is, and send what was typed", async () => {
    const noContent = () => new Response(null, { status: 204 });
    const cloud = fakeCloud({
      ...answers,
      [`POST ${path}`]: () => Response.json(web),
      [`PATCH ${path}/team_web`]: () => Response.json(web),
      [`DELETE ${path}/team_web`]: noContent,
      [`POST ${path}/team_web/members`]: () => Response.json(grace),
      [`PATCH ${path}/team_web/members/user_grace`]: noContent,
      [`DELETE ${path}/team_web/members/user_grace`]: noContent,
    });
    const page = await openPage("/organizations", () => (
      <TeamsPanel org={{ id: orgId, suspendedAt: null }} />
    ));
    const html = await page.html();
    for (const text of [web.name, web.slug, web.description]) expect(html).toContain(text);
    expect(buttonTag(html, "Members of Web Platform")).toContain('aria-expanded="false"');

    const params = { orgId, teamId: web.id };
    await createTeam(orgId, formOf({ name: " Web Platform ", slug: "", description: "" }));
    expect(cloud.to(`POST ${path}`)).toMatchObject([
      { body: { name: "Web Platform", description: null } },
    ]);
    expect(cloud.to(`POST ${path}`)[0]!.body).not.toHaveProperty("slug");
    await updateTeam(params, formOf({ name: "Web", slug: "web", description: "New" }));
    expect(cloud.to(`PATCH ${path}/team_web`)).toMatchObject([
      { body: { name: "Web", slug: "web", description: "New" } },
    ]);
    await addTeamMember(params, { userId: "user_linus", role: "member" });
    expect(cloud.to(`POST ${path}/team_web/members`)).toMatchObject([
      { body: { userId: "user_linus", role: "member" } },
    ]);
    await setTeamRole(params, grace.userId, "member");
    expect(cloud.to(`PATCH ${path}/team_web/members/user_grace`)).toMatchObject([
      { body: { role: "member" } },
    ]);
    await removeTeamMember(params, grace.userId);
    expect(cloud.to(`DELETE ${path}/team_web/members/user_grace`)).toHaveLength(1);
    await deleteTeam(params);
    expect(cloud.to(`DELETE ${path}/team_web`)).toHaveLength(1);
  });

  it("show who is in one, and are read-only while the org is suspended", async () => {
    fakeCloud(answers);
    const team = { ...web, orgId };
    const members = async (readOnly: boolean) =>
      (
        await openPage("/organizations", () => <TeamMembers team={team} readOnly={readOnly} />)
      ).html();
    const remove = "Remove grace@example.test from the team";
    const open = await members(false);
    expect(open).toContain("viewer");
    expect(open).toContain("Add to team");
    expect(buttonTag(open, remove)).not.toContain("disabled=");
    const locked = await members(true);
    expect(locked).not.toContain("Add to team");
    expect(buttonTag(locked, remove)).toContain("disabled=");

    const panel = await (
      await openPage("/organizations", () => <TeamsPanel org={{ id: orgId, suspendedAt: AT }} />)
    ).html();
    expect(panel).toContain("read-only while the organization is suspended");
    for (const name of ["Edit Web Platform", "Delete Web Platform"]) {
      expect(buttonTag(panel, name)).toContain("disabled=");
    }
  });
});

describe("an organization's settings", () => {
  const path = "/v1/admin/orgs/org_acme/settings";
  const inputs = (html: string) => html.match(/<input[^>]*type="(?:checkbox|number)"[^>]*>/gu)!;

  it("show what holds now, also after a change", async () => {
    let current: object = settings;
    const cloud = fakeCloud({
      ...asOrgAdmin,
      [`GET ${path}`]: () => Response.json(current),
      [`PATCH ${path}`]: ({ body }) => {
        current = { ...current, ...(body as object), updatedAt: AT };
        return Response.json(current);
      },
    });
    const page = await openPage("/organizations", () => (
      <OrgSettingsPanel org={{ id: orgId, suspendedAt: null }} />
    ));
    const checked = async () =>
      inputs(await page.html()).map((tag) => tag.includes('checked=""') || /value="8"/u.test(tag));
    expect(await checked()).toEqual([
      true,
      false,
      false,
      true,
      false,
      false,
      false,
      true,
      false,
      false,
    ]);
    expect(await page.html()).toContain("Guest sharing");
    expect(await page.html()).toContain("Save settings");

    const input = {
      allowPublicShareLinks: false,
      defaultGrantMaxHours: 8,
      enforceSandboxOnlySharing: true,
      allowGuestLinks: false,
      maxGuestLinksPerEnv: 8,
      requireMfaForPasswordUsers: true,
      sessionMaxAgeDays: 8,
    };
    await page.mutate(() => updateOrgSettings(orgId, input));
    expect(cloud.to(`PATCH ${path}`)).toMatchObject([{ body: input }]);
    expect(await checked()).toEqual([
      false,
      true,
      true,
      true,
      true,
      true,
      false,
      false,
      true,
      false,
    ]);
  });

  it("are read-only while it is suspended", async () => {
    fakeCloud({ ...asOrgAdmin, [`GET ${path}`]: () => Response.json(settings) });
    const html = await (
      await openPage("/organizations", () => (
        <OrgSettingsPanel org={{ id: orgId, suspendedAt: AT }} />
      ))
    ).html();
    expect(html).toContain("read-only while the organization is suspended");
    expect(html).not.toContain("Save settings");
    for (const tag of inputs(html)) expect(tag).toContain("disabled=");
  });
});

describe("invitation links", () => {
  const path = "/accept-invitation?id=inv_1";

  it("open in the web app the build names, or else on this origin", () => {
    expect(inviteLink(path, "https://app.example.test/")).toBe(`https://app.example.test${path}`);
    expect(inviteLink(path, "")).toBe(`https://admin.example.test${path}`);
  });

  it("are shown in full beside the copy button", () => {
    const url = inviteLink(path, "https://app.example.test");
    const html = renderToString(<CopyLink label="Link" url={url} />);
    expect(html).toContain(`value="${url}"`);
    expect(html).toContain("Copy");
  });
});

describe("suspending an organization", () => {
  const org = (suspendedReason: string | null, suspendedAt: string | null) => ({
    id: orgId,
    name: "Acme",
    slug: "acme",
    createdAt: AT,
    memberCount: 1,
    environmentCount: 0,
    suspendedAt,
    suspendedReason,
  });
  const members = {
    "GET /v1/admin/orgs/org_acme/members": () => Response.json({ members: [] }),
  };

  it("sends the reason, shows it, and is undone", async () => {
    let current = org(null, null);
    const cloud = fakeCloud({
      ...asSuperadmin,
      ...members,
      "GET /v1/admin/orgs": () => Response.json({ orgs: [current] }),
      "POST /v1/admin/orgs/org_acme/suspend": ({ body }) => {
        current = org((body as { reason: string | null }).reason, AT);
        return Response.json(current);
      },
      "POST /v1/admin/orgs/org_acme/unsuspend": () => {
        current = org(null, null);
        return Response.json(current);
      },
    });
    const page = await openPage("/organizations?org=org_acme", OrganizationsPage);
    expect(buttonTag(await page.html(), "Suspend Acme")).toBeDefined();

    await page.mutate(() => suspendOrg(orgId, formOf({ reason: " Unpaid invoice " })));
    const suspended = await page.html();
    expect(suspended).toContain("Reason: Unpaid invoice");
    expect(buttonTag(suspended, "Suspend Acme")).toBeUndefined();
    expect(buttonTag(suspended, "Unsuspend Acme")).toBeDefined();

    await page.mutate(() => unsuspendOrg(orgId));
    expect(await page.html()).not.toContain("Suspended");

    await page.mutate(() => suspendOrg(orgId, formOf({ reason: "  " })));
    expect(cloud.to("POST /v1/admin/orgs/org_acme/suspend").at(-1)?.body).toEqual({ reason: null });
    expect(await page.html()).toContain("No reason was given.");
  });

  it("is not offered to the organization's own admins, who still see why", async () => {
    fakeCloud({
      ...asOrgAdmin,
      ...members,
      "GET /v1/admin/orgs": () => Response.json({ orgs: [org("Unpaid invoice", AT)] }),
    });
    const html = await (await openPage("/organizations?org=org_acme", OrganizationsPage)).html();
    for (const page of ["environments", "policies", "analytics", "audit-logs"]) {
      expect(html).toContain(`href="/${page}?org=org_acme"`);
    }
    expect(html).toContain("Reason: Unpaid invoice");
    expect(buttonTag(html, "Unsuspend Acme")).toBeUndefined();
  });
});

describe("managing accounts", () => {
  const account = (name: string) => ({
    id: `user_${name}`,
    email: `${name}@example.test`,
    name,
    instanceRole: "user",
    banned: false,
    banReason: null,
    createdAt: AT,
    activeSessionCount: 0,
    orgCount: 0,
  });

  it("creates one, resets its password, and deletes it", async () => {
    let items = [account("ada")];
    const cloud = fakeCloud({
      ...asSuperadmin,
      "GET /v1/admin/users": () => Response.json({ items, nextCursor: null }),
      "POST /v1/admin/users": () => {
        items = [account("ada"), account("bob")];
        return Response.json(account("bob"));
      },
      "POST /v1/admin/users/user_bob/reset-password": () =>
        Response.json({ ok: true, revokedSessions: 2 }),
      "DELETE /v1/admin/users/user_bob": () => {
        items = [account("ada")];
        return Response.json({ deleted: true });
      },
    });
    const page = await openPage("/users", UsersPage);
    expect(await page.html()).toContain("Create user");

    // A password keeps the spaces it was typed with.
    const typed = { email: " bob@example.test ", name: "Bob", password: " secret 1 " };
    await page.mutate(() => createUser(formOf({ ...typed, orgId: "org_acme", role: "admin" })));
    await page.mutate(() => createUser(formOf({ ...typed, orgId: "", role: "admin" })));
    const sent = { email: "bob@example.test", name: "Bob", password: " secret 1 " };
    expect(cloud.to("POST /v1/admin/users").map(({ body }) => body)).toEqual([
      { ...sent, orgId: "org_acme", role: "admin" },
      sent,
    ]);

    const html = await page.html();
    for (const action of ["Reset the password of", "Delete"]) {
      expect(buttonTag(html, `${action} bob@example.test`)).toBeDefined();
      expect(buttonTag(html, `${action} ada@example.test`)).toBeUndefined();
    }

    await page.mutate(() => resetPassword("user_bob", formOf({ password: "new-secret" })));
    expect(cloud.to("POST /v1/admin/users/user_bob/reset-password")[0]?.body).toEqual({
      password: "new-secret",
    });
    await page.mutate(() => deleteUser("user_bob"));
    expect(await page.html()).not.toContain("bob@example.test");
  });
});

it("resets the second factor of whoever has one", async () => {
  const user = (name: string, mfaEnabled: boolean) => ({
    id: `user_${name}`,
    email: `${name}@example.test`,
    name,
    instanceRole: "user",
    banned: false,
    banReason: null,
    createdAt: AT,
    activeSessionCount: 0,
    orgCount: 0,
    mfaEnabled,
  });
  let bobs = true;
  const RESET = "POST /v1/admin/users/user_bob/reset-mfa";
  const cloud = fakeCloud({
    ...asSuperadmin,
    "GET /v1/admin/users": () =>
      Response.json({ items: [user("bob", bobs), user("eve", false)], nextCursor: null }),
    [RESET]: () => {
      bobs = false;
      return new Response(null, { status: 204 });
    },
  });
  const page = await openPage("/users", UsersPage);
  const html = await page.html();
  expect(buttonTag(html, "Reset 2FA of bob@example.test")).toBeDefined();
  expect(buttonTag(html, "Reset 2FA of eve@example.test")).toBeUndefined();
  await page.mutate(() => resetMfa("user_bob"));
  expect(cloud.to(RESET)).toHaveLength(1);
  expect(buttonTag(await page.html(), "Reset 2FA of bob@example.test")).toBeUndefined();
});

it("stops a superadmin from banning or demoting themselves only", async () => {
  const user = (name: string, banned: boolean) => ({
    id: `user_${name}`,
    email: `${name}@example.test`,
    name,
    instanceRole: "superadmin",
    banned,
    banReason: banned ? "Left the company" : null,
    createdAt: AT,
    activeSessionCount: 1,
    orgCount: 1,
  });
  const cloud = fakeCloud({
    ...asSuperadmin,
    "GET /v1/admin/users": () =>
      Response.json({
        items: [user("ada", false), user("bob", false), user("eve", true)],
        nextCursor: null,
      }),
  });
  const html = await (await openPage("/users?query=example", UsersPage)).html();
  expect(cloud.to("GET /v1/admin/users")[0]?.query).toMatchObject({ query: "example" });
  expect(buttonTag(html, "Ban ada@example.test")).toContain("disabled=");
  expect(buttonTag(html, "Remove superadmin from ada@example.test")).toContain("disabled=");
  expect(buttonTag(html, "Ban bob@example.test")).not.toContain("disabled=");
  expect(buttonTag(html, "Revoke sessions of bob@example.test")).not.toContain("disabled=");
  expect(buttonTag(html, "Unban eve@example.test")).toBeDefined();
  expect(html).toContain("Left the company");
});

it("filters audit logs by the address, and follows the cursor with the same filters", async () => {
  const log = (id: string) => ({
    id,
    orgId,
    actorUserId: ADA.id,
    actorEmail: ADA.email,
    action: "environment.unlinked",
    targetType: "environment",
    targetId: id,
    ipAddress: null,
    userAgent: null,
    metadata: {},
    createdAt: AT,
  });
  const cloud = fakeCloud({
    ...asSuperadmin,
    "GET /v1/admin/audit-logs": ({ query }) =>
      Response.json(
        query.cursor === "next"
          ? { items: [log("env_2")], nextCursor: null }
          : { items: [log("env_1")], nextCursor: "next" },
      ),
  });
  const filters = { action: "environment.unlinked", actorUserId: ADA.id };
  const page = await openPage(
    `/audit-logs?${new URLSearchParams({ org: orgId, ...filters }).toString()}`,
    AuditLogsPage,
  );
  const first = await page.html();
  expect(first).toContain("environment:env_1");
  expect(first).toContain("Load more");

  await page.queryClient.fetchInfiniteQuery({
    ...auditLogsQuery({ orgId, ...filters, targetType: undefined }),
    pages: 2,
  });
  const both = await page.html();
  expect(both).toContain("environment:env_2");
  expect(both).not.toContain("Load more");
  const queries = cloud.to("GET /v1/admin/audit-logs").map((call) => call.query);
  expect(queries.at(-1)).toEqual({ orgId, ...filters, limit: "50", cursor: "next" });
  expect(queries[0]).toEqual({ orgId, ...filters, limit: "50" });
});

it("leads from an actor to their account, or to what else they did", async () => {
  const actors = [
    { actorUserId: ADA.id, actorEmail: ADA.email },
    { actorUserId: "user_gone", actorEmail: null },
    { actorUserId: null, actorEmail: null },
  ];
  const linksFor = async (admin: typeof asOrgAdmin) => {
    fakeCloud({
      ...admin,
      "GET /v1/admin/audit-logs": () =>
        Response.json({
          items: actors.map((actor, index) => ({
            id: `log_${index}`,
            orgId,
            ...actor,
            action: "session.created",
            targetType: null,
            targetId: null,
            ipAddress: null,
            userAgent: null,
            metadata: {},
            createdAt: AT,
          })),
          nextCursor: null,
        }),
    });
    const html = await (await openPage("/audit-logs", AuditLogsPage)).html();
    return html.match(/href="[^"]*\?[^"]*"/gu);
  };
  const gone = 'href="/audit-logs?actorUserId=user_gone"';
  expect(await linksFor(asSuperadmin)).toEqual(['href="/users?query=ada%40example.test"', gone]);
  expect(await linksFor(asOrgAdmin)).toEqual(['href="/audit-logs?actorUserId=user_ada"', gone]);
});

it("narrows audit logs to a period, shown in the reader's own time", async () => {
  const period = { since: "2026-12-01T00:00:00.000Z", until: "2026-12-29T10:30:00.000Z" };
  const cloud = fakeCloud({
    ...asSuperadmin,
    "GET /v1/admin/audit-logs": () => Response.json({ items: [], nextCursor: null }),
  });
  const html = await (
    await openPage(`/audit-logs?${new URLSearchParams(period).toString()}`, AuditLogsPage)
  ).html();
  expect(cloud.to("GET /v1/admin/audit-logs")[0]?.query).toMatchObject(period);
  const since = toLocalInput(period.since);
  expect(since).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/u);
  expect(html).toContain(`value="${since}"`);
  expect(fromLocalInput(since)).toBe(period.since);
  expect(fromLocalInput("")).toBeUndefined();
  expect(toLocalInput("last week")).toBe("");
});

it("exports audit logs as the server wrote them, with the filters and the session", async () => {
  const csv = 'id,action\r\n1,"a ""quoted"" one"\r\n';
  const cloud = fakeCloud({
    "GET /v1/admin/audit-logs/export": ({ query }) =>
      query.format === "csv"
        ? new Response(csv, {
            headers: { "content-type": "text/csv; charset=utf-8", [TRUNCATED]: "true" },
          })
        : query.since === undefined
          ? Response.json([], { headers: { [TRUNCATED]: "false" } })
          : refusal("CabriCodeValidationError", 400, "since is not a time."),
  });
  expect(await exportAuditLogs({ format: "csv", orgId, action: "member.removed" })).toEqual({
    content: csv,
    truncated: true,
  });
  const [call] = cloud.to("GET /v1/admin/audit-logs/export");
  expect(call?.query).toEqual({ format: "csv", orgId, action: "member.removed" });
  expect(call?.authorization).toBe("Bearer jwt");
  expect(await exportAuditLogs({ format: "json" })).toEqual({ content: "[]", truncated: false });
  await expect(exportAuditLogs({ format: "json", since: "x" })).rejects.toThrow(
    "since is not a time.",
  );
});
