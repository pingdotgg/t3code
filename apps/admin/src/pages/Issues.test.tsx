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

import { CabriCodeAdminWorkflowState } from "@t3tools/contracts/cabricodeAdmin";
import { CabriCodeIssueScopeKey, CabriCodeOrgId } from "@t3tools/contracts/cabricodeCloud";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  createLabel,
  deleteLabel,
  LabelsPanel,
  updateLabel,
} from "../components/issues/LabelsPanel";
import { createScope, updateScope } from "../components/issues/ScopeList";
import {
  createTemplate,
  deleteTemplate,
  replaceTemplate,
  TemplatesPanel,
} from "../components/issues/TemplatesPanel";
import {
  draftOf,
  moveState,
  saveWorkflow,
  workflowInput,
} from "../components/issues/WorkflowEditor";
import { IssuesPage } from "./Issues";

const decodeStates = Schema.decodeUnknownSync(Schema.Array(CabriCodeAdminWorkflowState));
const orgId = CabriCodeOrgId.make("org_acme");
const params = { orgId, scopeKey: CabriCodeIssueScopeKey.make("WEB") };
const SCOPES = "/v1/admin/orgs/org_acme/issue-scopes";
const WEB = `${SCOPES}/WEB`;

const org = (id: string) => ({
  id,
  name: id,
  slug: id,
  createdAt: AT,
  memberCount: 1,
  environmentCount: 0,
  suspendedAt: null,
  suspendedReason: null,
});
const scope = (key: string, change: object = {}) => ({
  id: `scope_${key}`,
  key,
  name: `${key} issues`,
  archivedAt: null as string | null,
  issueCount: 2,
  createdAt: AT,
  updatedAt: AT,
  ...change,
});
const state = (name: string, kind: string, issueCount = 0) => ({
  name,
  kind,
  category: kind === "completed" ? "closed" : "open",
  closeReason: null,
  issueCount,
});
const states = [
  state("Todo", "unstarted", 2),
  state("Doing", "started"),
  state("Done", "completed"),
];
const label = { id: "label_1", name: "bug", color: "ff0000", issueCount: 3 };
const template = {
  id: "template_1",
  name: "Bug report",
  description: null,
  titlePrefix: "Bug: ",
  body: "",
  labelIds: ["label_1"],
  createdAt: AT,
  updatedAt: AT,
};
const detail = (current = scope("WEB")) => ({
  scope: current,
  states,
  labels: [label],
  templates: [template],
});

describe("choosing an organization", () => {
  it("is asked of someone who manages several", async () => {
    const cloud = fakeCloud({
      ...asSuperadmin,
      "GET /v1/admin/orgs": () => Response.json({ orgs: [org("org_acme"), org("org_other")] }),
    });
    const html = await (await openPage("/issues", IssuesPage)).html();
    expect(html).toContain("Select an organization to manage its issues.");
    expect(html).not.toContain("Create scope");
    expect(cloud.calls.filter(({ route }) => route.includes("issue-scopes"))).toEqual([]);
  });

  it("is not asked of someone who manages one", async () => {
    fakeCloud({
      ...asOrgAdmin,
      "GET /v1/admin/orgs": () => Response.json({ orgs: [org("org_acme")] }),
      [`GET ${SCOPES}`]: () => Response.json({ scopes: [scope("WEB")] }),
    });
    const html = await (await openPage("/issues", IssuesPage)).html();
    expect(html).toContain('href="/issues"');
    expect(html).toContain("WEB issues");
    expect(html).toContain("Pick a scope");
  });
});

it("creates, renames and archives a scope, which then is read-only", async () => {
  let scopes = [scope("WEB")];
  const cloud = fakeCloud({
    ...asOrgAdmin,
    [`GET ${SCOPES}`]: () => Response.json({ scopes }),
    [`GET ${WEB}`]: () => Response.json(detail(scopes[0])),
    [`POST ${SCOPES}`]: () => {
      scopes = [...scopes, scope("API")];
      return Response.json(scope("API"));
    },
    [`PATCH ${WEB}`]: ({ body }) => {
      const { name, archived } = body as { name?: string; archived?: boolean };
      const changed = scope("WEB", { ...(name && { name }), archivedAt: archived ? AT : null });
      scopes = [changed, scope("API")];
      return Response.json(changed);
    },
  });
  const page = await openPage("/issues?org=org_acme&scope=WEB", IssuesPage);
  const html = await page.html();
  expect(buttonTag(html, "Archive WEB")).toBeDefined();
  // Its two issues would have no state left.
  expect(buttonTag(html, "Delete Todo")).toContain("disabled=");
  expect(buttonTag(html, "Delete Doing")).not.toContain("disabled=");

  await page.mutate(() => createScope(orgId, formOf({ key: " api ", name: " API issues " })));
  expect(cloud.to(`POST ${SCOPES}`)[0]?.body).toEqual({ key: "API", name: "API issues" });
  expect(await page.html()).toContain("API issues");

  await page.mutate(() => updateScope(params, { name: "Website" }));
  expect(await page.html()).toContain("Website");

  await page.mutate(() => updateScope(params, { archived: true }));
  const archived = await page.html();
  expect(cloud.to(`PATCH ${WEB}`).map(({ body }) => body)).toEqual([
    { name: "Website" },
    { archived: true },
  ]);
  expect(archived).toContain("so it is read-only");
  expect(buttonTag(archived, "Unarchive WEB")).toBeDefined();
  expect(buttonTag(archived, "Rename WEB")).toBeUndefined();
  expect(buttonTag(archived, "Delete Doing")).toContain("disabled=");
  expect(archived).not.toContain("Save workflow");
});

describe("the workflow", () => {
  const saved = decodeStates(states);

  it("names the list it began from, and what each renamed state was called", async () => {
    const cloud = fakeCloud({ [`PUT ${WEB}/states`]: () => Response.json({ states }) });
    const draft = draftOf(saved);
    const [todo, doing, done] = draft.states;
    if (!todo || !doing || !done) throw new Error("The draft lost a state.");
    await saveWorkflow(
      params,
      workflowInput({
        ...draft,
        states: moveState(
          [
            { ...todo, name: " Next " },
            { ...done, name: "Done " },
            { id: 9, name: "Dropped", kind: "canceled" },
          ],
          2,
          1,
        ),
      }),
    );
    expect(cloud.to(`PUT ${WEB}/states`)[0]?.body).toEqual({
      expected: ["Todo", "Doing", "Done"],
      states: [
        { name: "Next", kind: "unstarted", previousName: "Todo" },
        { name: "Dropped", kind: "canceled" },
        { name: "Done", kind: "completed" },
      ],
    });
  });

  it("is not saved over someone else's change", async () => {
    fakeCloud({
      [`PUT ${WEB}/states`]: () =>
        refusal("CabriCodeConflictError", 409, "The workflow changed. Reload it."),
    });
    await expect(saveWorkflow(params, workflowInput(draftOf(saved)))).rejects.toThrow(
      "The workflow changed. Reload it.",
    );
  });
});

it("creates, edits and deletes a label, with or without a color", async () => {
  const cloud = fakeCloud({
    ...asOrgAdmin,
    [`POST ${WEB}/labels`]: () => Response.json(label),
    [`PATCH ${WEB}/labels/label_1`]: () => Response.json(label),
    [`DELETE ${WEB}/labels/label_1`]: () => Response.json({ deleted: true }),
  });
  await createLabel(params, formOf({ name: " bug ", color: "#ff0000" }));
  await updateLabel(params, "label_1", formOf({ name: "bug" }));
  await deleteLabel(params, "label_1");
  expect(cloud.to(`POST ${WEB}/labels`)[0]?.body).toEqual({ name: "bug", color: "#ff0000" });
  expect(cloud.to(`PATCH ${WEB}/labels/label_1`)[0]?.body).toEqual({ name: "bug", color: null });
  expect(cloud.to(`DELETE ${WEB}/labels/label_1`)).toHaveLength(1);

  const page = await openPage("/issues", () => (
    <LabelsPanel params={params} labels={[label]} readOnly={false} />
  ));
  expect(await page.html()).toContain("background-color:#ff0000");
});

it("creates, replaces and deletes a template, keeping its text as typed", async () => {
  const cloud = fakeCloud({
    ...asOrgAdmin,
    [`POST ${WEB}/templates`]: () => Response.json(template),
    [`PUT ${WEB}/templates/template_1`]: () => Response.json(template),
    [`DELETE ${WEB}/templates/template_1`]: () => Response.json({ deleted: true }),
  });
  const body = "    code\n\nSteps:\n";
  await createTemplate(
    params,
    formOf({
      name: "Bug report",
      description: "For bugs",
      titlePrefix: "Bug: ",
      body,
      labelIds: ["label_1", "label_2"],
    }),
  );
  await replaceTemplate(
    params,
    "template_1",
    formOf({ name: "Blank", description: "", titlePrefix: "", body: "" }),
  );
  await deleteTemplate(params, "template_1");
  expect(cloud.to(`POST ${WEB}/templates`)[0]?.body).toEqual({
    name: "Bug report",
    description: "For bugs",
    titlePrefix: "Bug: ",
    body,
    labelIds: ["label_1", "label_2"],
  });
  expect(cloud.to(`PUT ${WEB}/templates/template_1`)[0]?.body).toEqual({
    name: "Blank",
    description: null,
    titlePrefix: null,
    body: "",
    labelIds: [],
  });
  expect(cloud.to(`DELETE ${WEB}/templates/template_1`)).toHaveLength(1);

  const page = await openPage("/issues", () => (
    <TemplatesPanel params={params} templates={[template]} labels={[label]} readOnly />
  ));
  const html = await page.html();
  expect(html).toContain("Bug report");
  expect(buttonTag(html, "Edit template Bug report")).toContain("disabled=");
});
