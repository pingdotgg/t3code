import { asOrgAdmin, AT, buttonTag, fakeCloud, formOf, openPage, refusal } from "../testkit/admin";

import type { CabriCodeAdminOrgSkill } from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import { describe, expect, it } from "vite-plus/test";

import { skillOf, slugOf } from "../components/skills/SkillFields";
import {
  createSkill,
  deleteSkill,
  matchingSkills,
  policySummary,
  SkillsPage,
  updateSkill,
} from "./Skills";

const orgId = CabriCodeOrgId.make("org_acme");
const PATH = "/v1/admin/orgs/org_acme/skills";
const skill = (slug: string, change: Partial<CabriCodeAdminOrgSkill> = {}) => ({
  id: `id-${slug}`,
  orgId,
  teamId: null,
  slug,
  name: slug,
  description: "",
  kind: "skill" as const,
  content: "# Content",
  modelPolicy: null,
  version: 1,
  enabled: true,
  createdByUserId: null,
  updatedByUserId: null,
  createdAt: AT,
  updatedAt: AT,
  ...change,
});
const library = [
  skill("review", { name: "Code review", version: 3, description: "Before merging" }),
  skill("notes", {
    kind: "prompt",
    teamId: "team_web",
    enabled: false,
    modelPolicy: { preferredProvider: "codex", preferredModel: "gpt-6", blockedModels: ["a"] },
  }),
];

const open = async ({
  slug = "acme",
  suspendedAt = null as string | null,
  skills = library,
} = {}) => {
  fakeCloud({
    ...asOrgAdmin,
    "GET /v1/admin/orgs": () =>
      Response.json({
        orgs: [
          {
            id: orgId,
            name: "Acme",
            slug,
            createdAt: AT,
            memberCount: 1,
            environmentCount: 0,
            suspendedAt,
            suspendedReason: null,
          },
        ],
      }),
    "GET /v1/admin/orgs/org_acme/teams": () =>
      Response.json({
        teams: [
          {
            id: "team_web",
            orgId,
            name: "Web team",
            slug: "web",
            description: null,
            memberCount: 1,
            createdAt: AT,
            updatedAt: AT,
          },
        ],
      }),
    [`GET ${PATH}`]: () => Response.json({ skills }),
  });
  return (await openPage("/skills", SkillsPage)).html();
};

describe("an organization's skills", () => {
  it("are listed with whom they are for, and where machines keep them", async () => {
    const html = await open();
    for (const shown of [
      "~/.cabricode/userdata/org-skills/acme/",
      "Code review",
      "v3",
      "Agent profiles",
      "Web team",
      "Prefers codex / gpt-6, 1 blocked",
      "Any model",
    ]) {
      expect(html).toContain(shown);
    }
    expect(html).not.toContain("cannot name a folder");
    expect(buttonTag(html, "Edit Code review")).toBeDefined();
    expect(html.match(/<input[^>]*aria-label="Enable Code review"[^>]*>/u)?.[0]).toContain(
      'checked=""',
    );
    expect(html.match(/<input[^>]*aria-label="Enable notes"[^>]*>/u)?.[0]).not.toContain(
      'checked=""',
    );
    expect(await open({ skills: [], slug: "a".repeat(64) })).toMatch(
      /cannot name a folder.*No skills yet\./su,
    );
  });

  it("cannot be changed while it is suspended", async () => {
    const html = await open({ suspendedAt: AT });
    expect(html).toContain("This organization is suspended");
    expect(html).not.toContain("New skill");
    expect(buttonTag(html, "Edit Code review")).toBeUndefined();
    expect(buttonTag(html, "Delete Code review")).toBeUndefined();
    expect(html.match(/<input[^>]*aria-label="Enable Code review"[^>]*>/u)?.[0]).toContain(
      'disabled=""',
    );
  });

  it("are narrowed by kind, scope and words together", () => {
    const found = (filter: Partial<Parameters<typeof matchingSkills>[1]>) =>
      matchingSkills(library, { kind: null, scope: null, search: "", ...filter }).map(
        ({ slug }) => slug,
      );
    expect(found({})).toEqual(["review", "notes"]);
    expect(found({ kind: "prompt" })).toEqual(["notes"]);
    expect(found({ scope: "org-wide" })).toEqual(["review"]);
    expect(found({ scope: "team_web" })).toEqual(["notes"]);
    expect(found({ search: " MERGING " })).toEqual(["review"]);
    expect(found({ kind: "prompt", search: "merging" })).toEqual([]);
  });

  it("say what their model policy asks for", () => {
    expect(policySummary(null)).toBe("Any model");
    expect(policySummary({ allowedModels: ["a", "b"] })).toBe("2 allowed");
  });

  it.each([
    ["Code review", "code-review"],
    ["  Écrire des tests! ", "ecrire-des-tests"],
    ["../../etc", "etc"],
    ["日本語", ""],
    [`${"a".repeat(62)} b`, "a".repeat(62)],
  ])("get a slug from their name: %j", (name, slug) => {
    expect(slugOf(name)).toBe(slug);
  });

  it("are read from the form as the API takes them", () => {
    const form = { name: " Review ", slug: "review", kind: "prompt", content: " kept \n" };
    expect(skillOf(formOf({ ...form, scope: "team_web", enabled: "on" }))).toEqual({
      ...form,
      name: "Review",
      teamId: "team_web",
      description: "",
      modelPolicy: null,
      enabled: true,
    });
    expect(
      skillOf(
        formOf({ ...form, scope: "org-wide", allowedModels: "a, b a", preferredModel: " a " }),
      ),
    ).toMatchObject({
      teamId: null,
      enabled: false,
      modelPolicy: { allowedModels: ["a", "b"], preferredModel: "a" },
    });
  });

  it("are changed in the organization they belong to", async () => {
    const saved = skill("review");
    const cloud = fakeCloud({
      ...asOrgAdmin,
      [`POST ${PATH}`]: () => refusal("CabriCodeConflictError", 409, "The slug is taken."),
      [`PATCH ${PATH}/id-review`]: () => Response.json(saved),
      [`DELETE ${PATH}/id-review`]: () => new Response(null, { status: 204 }),
    });
    const input = skillOf(
      formOf({ name: "Review", slug: "review", scope: "org-wide", content: "# Review" }),
    );
    await expect(createSkill(orgId, input)).rejects.toThrow("The slug is taken.");
    await updateSkill(orgId, "id-review", { enabled: false });
    await deleteSkill(orgId, "id-review");
    expect(cloud.to(`POST ${PATH}`)).toMatchObject([{ body: input }]);
    expect(cloud.to(`PATCH ${PATH}/id-review`)).toMatchObject([{ body: { enabled: false } }]);
    expect(cloud.to(`DELETE ${PATH}/id-review`)).toHaveLength(1);
  });
});
