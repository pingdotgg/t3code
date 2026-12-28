import type {
  CabriCodeAdminIssueLabel,
  CabriCodeAdminIssueLabelCreateInput,
  CabriCodeAdminIssueLabelUpdateInput,
  CabriCodeAdminIssueScope,
  CabriCodeAdminIssueScopeDetail,
  CabriCodeAdminIssueScopeUpdateInput,
  CabriCodeAdminIssueTemplate,
  CabriCodeAdminIssueTemplateInput,
  CabriCodeAdminWorkflowState,
  CabriCodeAdminWorkflowStatesInput,
} from "@t3tools/contracts/cabricodeAdmin";
import type {
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeIssueScopeCreateInput,
  CabriCodeIssueScopeKey,
  CabriCodeNotFoundError,
  CabriCodeOrgId,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, count, eq, inArray, ne, type SQL, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { recordAudit } from "../auth/audit.ts";
import * as CloudDb from "../db.ts";
import { insertScope, keyTaken } from "../issues/scopes.ts";
import * as IssueStream from "../issues/IssueStream.ts";
import { Uuid } from "../persistence/paging.ts";
import {
  issueLabelAssignments,
  issueLabels,
  issues,
  issueScopes,
  issueTemplateLabels,
  issueTemplates,
  type WorkflowState,
} from "../persistence/schema.ts";
import {
  type AdminCaller,
  conflict,
  invalid,
  isForbidden,
  isRefusal,
  lockManager,
  makeRequireOrg,
  makeTransaction,
  notFound,
} from "./guards.ts";

interface ScopeTarget {
  readonly orgId: CabriCodeOrgId;
  readonly scopeKey: CabriCodeIssueScopeKey;
}
type LabelTarget = ScopeTarget & { readonly labelId: string };
type TemplateTarget = ScopeTarget & { readonly templateId: string };

type ReadError = CabriCodeForbiddenError | CabriCodeNotFoundError | CloudDb.CloudDbError;
type WriteError = ReadError | CabriCodeValidationError | CabriCodeConflictError;

/** How an org's owners and admins set up its issue scopes. */
export class IssueAdminService extends Context.Service<
  IssueAdminService,
  {
    /** Archived ones too. */
    readonly listScopes: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<ReadonlyArray<CabriCodeAdminIssueScope>, ReadError>;
    readonly createScope: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeIssueScopeCreateInput,
    ) => Effect.Effect<CabriCodeAdminIssueScope, WriteError>;
    readonly getScope: (
      caller: AdminCaller,
      target: ScopeTarget,
    ) => Effect.Effect<CabriCodeAdminIssueScopeDetail, ReadError>;
    readonly updateScope: (
      caller: AdminCaller,
      target: ScopeTarget,
      input: CabriCodeAdminIssueScopeUpdateInput,
    ) => Effect.Effect<CabriCodeAdminIssueScope, WriteError>;
    /** Replaces the whole list. Renamed states take their issues along; used ones cannot go. */
    readonly setStates: (
      caller: AdminCaller,
      target: ScopeTarget,
      input: CabriCodeAdminWorkflowStatesInput,
    ) => Effect.Effect<ReadonlyArray<CabriCodeAdminWorkflowState>, WriteError>;
    readonly createLabel: (
      caller: AdminCaller,
      target: ScopeTarget,
      input: CabriCodeAdminIssueLabelCreateInput,
    ) => Effect.Effect<CabriCodeAdminIssueLabel, WriteError>;
    readonly updateLabel: (
      caller: AdminCaller,
      target: LabelTarget,
      input: CabriCodeAdminIssueLabelUpdateInput,
    ) => Effect.Effect<CabriCodeAdminIssueLabel, WriteError>;
    readonly deleteLabel: (
      caller: AdminCaller,
      target: LabelTarget,
    ) => Effect.Effect<void, ReadError>;
    readonly createTemplate: (
      caller: AdminCaller,
      target: ScopeTarget,
      input: CabriCodeAdminIssueTemplateInput,
    ) => Effect.Effect<CabriCodeAdminIssueTemplate, WriteError>;
    readonly replaceTemplate: (
      caller: AdminCaller,
      target: TemplateTarget,
      input: CabriCodeAdminIssueTemplateInput,
    ) => Effect.Effect<CabriCodeAdminIssueTemplate, WriteError>;
    readonly deleteTemplate: (
      caller: AdminCaller,
      target: TemplateTarget,
    ) => Effect.Effect<void, ReadError>;
  }
>()("@cabricode/cloud/admin/IssueAdminService") {}

type ScopeRow = typeof issueScopes.$inferSelect;
const isUuid = Schema.is(Uuid);
const lower = (text: string) => text.toLowerCase();

const selectScopes = async (
  tx: CloudDb.CloudDatabase,
  match: SQL | undefined,
): Promise<ReadonlyArray<CabriCodeAdminIssueScope>> => {
  const rows = await tx
    .select({ scope: issueScopes, issueCount: count(issues.id) })
    .from(issueScopes)
    .leftJoin(issues, eq(issues.scopeId, issueScopes.id))
    .where(match)
    .groupBy(issueScopes.id)
    .orderBy(asc(issueScopes.key));
  return rows.map(({ scope, issueCount }) => ({
    id: scope.id,
    key: scope.key,
    name: scope.name,
    archivedAt: scope.archivedAt?.toISOString() ?? null,
    issueCount,
    createdAt: scope.createdAt.toISOString(),
    updatedAt: scope.updatedAt.toISOString(),
  }));
};

/** Archived issues count too: they still hold the state's name. */
const countByState = async (tx: CloudDb.CloudDatabase, scopeId: string) => {
  const rows = await tx
    .select({ name: issues.stateName, total: count() })
    .from(issues)
    .where(eq(issues.scopeId, scopeId))
    .groupBy(issues.stateName);
  const totals = new Map(rows.map(({ name, total }) => [name, total]));
  return (name: string) => totals.get(name) ?? 0;
};

const withCounts = async (
  tx: CloudDb.CloudDatabase,
  scopeId: string,
  states: ReadonlyArray<WorkflowState>,
): Promise<ReadonlyArray<CabriCodeAdminWorkflowState>> => {
  const countOf = await countByState(tx, scopeId);
  return states.map(({ name, kind, category, closeReason }) => ({
    name,
    kind,
    category,
    closeReason: closeReason ?? null,
    issueCount: countOf(name),
  }));
};

const selectLabels = (
  tx: CloudDb.CloudDatabase,
  match: SQL | undefined,
): Promise<ReadonlyArray<CabriCodeAdminIssueLabel>> =>
  tx
    .select({
      id: issueLabels.id,
      name: issueLabels.name,
      color: issueLabels.color,
      issueCount: count(issueLabelAssignments.issueId),
    })
    .from(issueLabels)
    .leftJoin(issueLabelAssignments, eq(issueLabelAssignments.labelId, issueLabels.id))
    .where(match)
    .groupBy(issueLabels.id)
    .orderBy(asc(issueLabels.name), asc(issueLabels.id))
    .then((rows) => rows);

const selectTemplates = async (
  tx: CloudDb.CloudDatabase,
  match: SQL | undefined,
): Promise<ReadonlyArray<CabriCodeAdminIssueTemplate>> => {
  const rows = await tx
    .select()
    .from(issueTemplates)
    .where(match)
    .orderBy(asc(issueTemplates.name), asc(issueTemplates.id));
  const labels = await tx
    .select()
    .from(issueTemplateLabels)
    .where(
      inArray(
        issueTemplateLabels.templateId,
        rows.map(({ id }) => id),
      ),
    )
    .orderBy(asc(issueTemplateLabels.labelId));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    titlePrefix: row.titlePrefix,
    body: row.body,
    labelIds: labels.flatMap(({ templateId, labelId }) => (templateId === row.id ? [labelId] : [])),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }));
};

type StateInput = CabriCodeAdminWorkflowStatesInput["states"][number];

const toState = ({ name, kind }: StateInput): WorkflowState =>
  kind === "completed" || kind === "canceled"
    ? { name, kind, category: "closed", closeReason: kind }
    : { name, kind, category: "open" };

/** What is wrong with a list whatever the scope has now, or undefined. */
const checkStates = (states: ReadonlyArray<StateInput>) => {
  const isRepeated = (names: ReadonlyArray<string>) => new Set(names).size !== names.length;
  if (isRepeated(states.map(({ name }) => lower(name)))) {
    return invalid("Two states have the same name.");
  }
  if (isRepeated(states.flatMap(({ previousName }) => previousName ?? []))) {
    return invalid("Two states rename the same one.");
  }
  const categories = states.map((state) => toState(state).category);
  if (!categories.includes("open")) return invalid("At least one state must be open.");
  if (!categories.includes("closed")) return invalid("At least one state must be closed.");
  return undefined;
};

const normalizeColor = (color: string | null) =>
  color === null ? null : `#${lower(color.replace(/^#/, ""))}`;

export const layer = Layer.effect(
  IssueAdminService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const stream = yield* IssueStream.IssueStream;
    const transaction = makeTransaction(db);
    const requireOrg = makeRequireOrg(db);

    const scopeOf = ({ orgId, scopeKey }: ScopeTarget) =>
      and(eq(issueScopes.orgId, orgId), eq(issueScopes.key, scopeKey));

    /**
     * Changes a scope nobody else can change, or file an issue in, meanwhile. Clients then read
     * everything again: any issue may show what changed.
     */
    const change = <A>(
      caller: AdminCaller,
      target: ScopeTarget,
      operation: string,
      body: (tx: CloudDb.CloudDatabase, scope: ScopeRow) => Promise<A>,
    ) =>
      requireOrg(caller, target.orgId).pipe(
        Effect.andThen(
          transaction(operation, async (tx) => {
            const [scope] = await tx
              .select()
              .from(issueScopes)
              .where(scopeOf(target))
              .for("update");
            const current = await lockManager(tx, caller, target.orgId);
            if (isForbidden(current)) return current;
            if (!scope) return notFound("Issue scope");
            return body(tx, scope);
          }),
        ),
        Effect.tap(() => stream.publish(target.orgId, [{ type: "reset" }])),
      );

    const audit = (
      tx: CloudDb.CloudDatabase,
      { principal, headers }: AdminCaller,
      scope: Pick<ScopeRow, "orgId" | "key">,
      action: string,
      metadata: Readonly<Record<string, unknown>> = {},
      target = { targetType: "issue_scope", targetId: scope.key as string },
    ) =>
      recordAudit(tx, {
        action,
        orgId: scope.orgId,
        actorUserId: principal.userId,
        ...target,
        metadata: { scopeKey: scope.key, ...metadata },
        headers,
      });

    const findLabel = async (tx: CloudDb.CloudDatabase, scope: ScopeRow, labelId: string) =>
      isUuid(labelId)
        ? (
            await tx
              .select()
              .from(issueLabels)
              .where(and(eq(issueLabels.id, labelId), eq(issueLabels.scopeId, scope.id)))
          )[0]
        : undefined;
    const labelTarget = (id: string) => ({ targetType: "issue_label", targetId: id });
    const labelExists = () => conflict("A label with this name exists already.");

    const templateIn = (scope: ScopeRow, templateId: string) =>
      and(eq(issueTemplates.id, templateId), eq(issueTemplates.scopeId, scope.id));
    const templateTarget = (id: string) => ({ targetType: "issue_template", targetId: id });

    /** Refuses a taken name and labels of another scope. The lock on the scope keeps both true. */
    const checkTemplate = async (
      tx: CloudDb.CloudDatabase,
      scope: ScopeRow,
      { name, labelIds = [] }: CabriCodeAdminIssueTemplateInput,
      templateId?: string,
    ) => {
      const [taken] = await tx
        .select({ id: issueTemplates.id })
        .from(issueTemplates)
        .where(
          and(
            eq(issueTemplates.scopeId, scope.id),
            sql`lower(${issueTemplates.name}) = lower(${name})`,
            templateId === undefined ? undefined : ne(issueTemplates.id, templateId),
          ),
        );
      if (taken) return conflict("A template with this name exists already.");
      const wanted = [...new Set(labelIds)];
      const found = wanted.every((id) => isUuid(id))
        ? await tx
            .select({ id: issueLabels.id })
            .from(issueLabels)
            .where(and(eq(issueLabels.scopeId, scope.id), inArray(issueLabels.id, wanted)))
        : [];
      return found.length === wanted.length
        ? found.map(({ id }) => id)
        : invalid("A label of the template is not one of this scope.");
    };
    const templateRow = (input: CabriCodeAdminIssueTemplateInput) => ({
      name: input.name,
      description: input.description || null,
      titlePrefix: input.titlePrefix || null,
      body: input.body,
    });
    const setTemplateLabels = async (
      tx: CloudDb.CloudDatabase,
      templateId: string,
      labelIds: ReadonlyArray<string>,
    ) => {
      await tx.delete(issueTemplateLabels).where(eq(issueTemplateLabels.templateId, templateId));
      if (labelIds.length === 0) return;
      await tx
        .insert(issueTemplateLabels)
        .values(labelIds.map((labelId) => ({ templateId, labelId })));
    };

    return IssueAdminService.of({
      listScopes: Effect.fn("IssueAdminService.listScopes")(function* (caller, orgId) {
        yield* requireOrg(caller, orgId);
        return yield* db.run("admin-list-issue-scopes", (tx) =>
          selectScopes(tx, eq(issueScopes.orgId, orgId)),
        );
      }),

      createScope: Effect.fn("IssueAdminService.createScope")(function* (caller, orgId, input) {
        yield* requireOrg(caller, orgId);
        const created = yield* transaction("admin-create-issue-scope", async (tx) => {
          const current = await lockManager(tx, caller, orgId);
          if (isForbidden(current)) return current;
          const scope = await insertScope(tx, orgId, input, {
            actorUserId: caller.principal.userId,
            headers: caller.headers,
          });
          if (scope === null) return keyTaken(input.key);
          return (await selectScopes(tx, eq(issueScopes.id, scope.id)))[0]!;
        });
        yield* stream.publish(orgId, [{ type: "reset" }]);
        return created;
      }),

      getScope: Effect.fn("IssueAdminService.getScope")(function* (caller, target) {
        yield* requireOrg(caller, target.orgId);
        return yield* transaction("admin-get-issue-scope", async (tx) => {
          const [row] = await tx.select().from(issueScopes).where(scopeOf(target));
          if (!row) return notFound("Issue scope");
          return {
            scope: (await selectScopes(tx, eq(issueScopes.id, row.id)))[0]!,
            states: await withCounts(tx, row.id, row.workflowStates),
            labels: await selectLabels(tx, eq(issueLabels.scopeId, row.id)),
            templates: await selectTemplates(tx, eq(issueTemplates.scopeId, row.id)),
          };
        });
      }),

      updateScope: Effect.fn("IssueAdminService.updateScope")(function* (
        caller,
        target,
        { name, archived },
      ) {
        if (name === undefined && archived === undefined) {
          return yield* invalid("There is nothing to change.");
        }
        return yield* change(caller, target, "admin-update-issue-scope", async (tx, scope) => {
          const renamed = name !== undefined && name !== scope.name;
          const moved = archived !== undefined && archived !== (scope.archivedAt !== null);
          if (renamed || moved) {
            await tx
              .update(issueScopes)
              .set({
                ...(renamed && { name }),
                ...(moved && { archivedAt: archived ? sql`now()` : null }),
                updatedAt: sql`now()`,
              })
              .where(eq(issueScopes.id, scope.id));
          }
          if (renamed) {
            await audit(tx, caller, scope, "issue_scope.renamed", { from: scope.name, to: name });
          }
          if (moved) {
            await audit(tx, caller, scope, `issue_scope.${archived ? "archived" : "unarchived"}`);
          }
          return (await selectScopes(tx, eq(issueScopes.id, scope.id)))[0]!;
        });
      }),

      setStates: Effect.fn("IssueAdminService.setStates")(function* (caller, target, input) {
        const wrong = checkStates(input.states);
        if (wrong) return yield* wrong;
        return yield* change(caller, target, "admin-set-issue-states", async (tx, scope) => {
          const current = scope.workflowStates;
          if (
            current.length !== input.expected.length ||
            current.some(({ name }, index) => name !== input.expected[index])
          ) {
            return conflict("Someone else changed the states meanwhile. Load them again.");
          }
          const renamedFrom = new Set(input.states.map(({ previousName }) => previousName));
          const missing = input.states.find(
            ({ previousName }) =>
              previousName !== undefined && !current.some(({ name }) => name === previousName),
          );
          if (missing) return invalid(`There is no state "${missing.previousName}" to rename.`);
          const next = input.states.map((state) => ({
            state: toState(state),
            // Without a previous name it is the state of that name, unless another one takes it.
            previous:
              state.previousName ??
              current.find(
                ({ name }) => !renamedFrom.has(name) && lower(name) === lower(state.name),
              )?.name,
          }));
          const kept = next.flatMap(({ state, previous }) =>
            previous === undefined ? [] : [{ ...state, previous }],
          );
          const countOf = await countByState(tx, scope.id);
          for (const { name } of current) {
            const used = countOf(name);
            if (used > 0 && !kept.some(({ previous }) => previous === name)) {
              return conflict(
                `"${name}" still has ${used} ${used === 1 ? "issue" : "issues"}. Move them first.`,
              );
            }
          }
          if (kept.length > 0) {
            // One statement, so two states can swap names. `updated_at` stays: nobody edited these.
            await tx.execute(sql`
              update ${issues} set
                state_name = next.name,
                state_category = next.category,
                close_reason = next.close_reason,
                closed_at = case
                  when ${issues.stateCategory} = next.category then ${issues.closedAt}
                  when next.category = 'closed' then now()
                end
              from (values ${sql.join(
                kept.map(
                  ({ previous, name, category, closeReason }) =>
                    sql`(${previous}::text, ${name}::text, ${category}::text, ${closeReason ?? null}::text)`,
                ),
                sql`, `,
              )}) as next (previous, name, category, close_reason)
              where ${issues.scopeId} = ${scope.id}::uuid
                and ${issues.stateName} = next.previous
                and (${issues.stateName}, ${issues.stateCategory}, ${issues.closeReason})
                  is distinct from (next.name, next.category, next.close_reason)`);
          }
          const states = next.map(({ state }) => state);
          await tx
            .update(issueScopes)
            .set({ workflowStates: states, updatedAt: sql`now()` })
            .where(eq(issueScopes.id, scope.id));
          await audit(tx, caller, scope, "issue_workflow.changed", {
            from: current.map(({ name, kind }) => ({ name, kind })),
            to: next.map(({ state, previous }) => ({
              name: state.name,
              kind: state.kind,
              ...(previous !== undefined && previous !== state.name && { previousName: previous }),
            })),
          });
          return withCounts(tx, scope.id, states);
        });
      }),

      createLabel: Effect.fn("IssueAdminService.createLabel")((caller, target, { name, color }) =>
        change(caller, target, "admin-create-issue-label", async (tx, scope) => {
          const [created] = await tx
            .insert(issueLabels)
            .values({ scopeId: scope.id, name, color: normalizeColor(color) })
            .onConflictDoNothing()
            .returning({ id: issueLabels.id });
          if (!created) return labelExists();
          await audit(tx, caller, scope, "issue_label.created", { name }, labelTarget(created.id));
          return (await selectLabels(tx, eq(issueLabels.id, created.id)))[0]!;
        }),
      ),
      updateLabel: Effect.fn("IssueAdminService.updateLabel")(function* (
        caller,
        target,
        { name, color },
      ) {
        if (name === undefined && color === undefined) {
          return yield* invalid("There is nothing to change.");
        }
        return yield* change(caller, target, "admin-update-issue-label", async (tx, scope) => {
          const label = await findLabel(tx, scope, target.labelId);
          if (!label) return notFound("Label");
          if (name !== undefined) {
            const [taken] = await tx
              .select({ id: issueLabels.id })
              .from(issueLabels)
              .where(
                and(
                  eq(issueLabels.scopeId, scope.id),
                  ne(issueLabels.id, label.id),
                  sql`lower(${issueLabels.name}) = lower(${name})`,
                ),
              );
            if (taken) return labelExists();
          }
          await tx
            .update(issueLabels)
            .set({
              ...(name !== undefined && { name }),
              ...(color !== undefined && { color: normalizeColor(color) }),
            })
            .where(eq(issueLabels.id, label.id));
          const [updated] = await selectLabels(tx, eq(issueLabels.id, label.id));
          await audit(
            tx,
            caller,
            scope,
            "issue_label.updated",
            {
              from: { name: label.name, color: label.color },
              to: { name: updated!.name, color: updated!.color },
            },
            labelTarget(label.id),
          );
          return updated!;
        });
      }),
      deleteLabel: Effect.fn("IssueAdminService.deleteLabel")((caller, target) =>
        change(caller, target, "admin-delete-issue-label", async (tx, scope) => {
          const label = await findLabel(tx, scope, target.labelId);
          if (!label) return notFound("Label");
          await tx.delete(issueLabels).where(eq(issueLabels.id, label.id));
          await audit(
            tx,
            caller,
            scope,
            "issue_label.deleted",
            { name: label.name },
            labelTarget(label.id),
          );
          return undefined;
        }),
      ),

      createTemplate: Effect.fn("IssueAdminService.createTemplate")((caller, target, input) =>
        change(caller, target, "admin-create-issue-template", async (tx, scope) => {
          const labelIds = await checkTemplate(tx, scope, input);
          if (isRefusal(labelIds)) return labelIds;
          const [created] = await tx
            .insert(issueTemplates)
            .values({ scopeId: scope.id, ...templateRow(input) })
            .returning({ id: issueTemplates.id });
          const { id } = created!;
          await setTemplateLabels(tx, id, labelIds);
          await audit(
            tx,
            caller,
            scope,
            "issue_template.created",
            { name: input.name },
            templateTarget(id),
          );
          return (await selectTemplates(tx, eq(issueTemplates.id, id)))[0]!;
        }),
      ),
      replaceTemplate: Effect.fn("IssueAdminService.replaceTemplate")((caller, target, input) =>
        change(caller, target, "admin-replace-issue-template", async (tx, scope) => {
          const match = templateIn(scope, target.templateId);
          const [existing] = await tx
            .select({ id: issueTemplates.id })
            .from(issueTemplates)
            .where(match);
          if (!existing) return notFound("Template");
          const labelIds = await checkTemplate(tx, scope, input, existing.id);
          if (isRefusal(labelIds)) return labelIds;
          await tx
            .update(issueTemplates)
            .set({ ...templateRow(input), updatedAt: sql`now()` })
            .where(match);
          await setTemplateLabels(tx, existing.id, labelIds);
          await audit(
            tx,
            caller,
            scope,
            "issue_template.updated",
            { name: input.name },
            templateTarget(existing.id),
          );
          return (await selectTemplates(tx, match))[0]!;
        }),
      ),
      deleteTemplate: Effect.fn("IssueAdminService.deleteTemplate")((caller, target) =>
        change(caller, target, "admin-delete-issue-template", async (tx, scope) => {
          const [deleted] = await tx
            .delete(issueTemplates)
            .where(templateIn(scope, target.templateId))
            .returning({ id: issueTemplates.id, name: issueTemplates.name });
          if (!deleted) return notFound("Template");
          await audit(
            tx,
            caller,
            scope,
            "issue_template.deleted",
            { name: deleted.name },
            templateTarget(deleted.id),
          );
          return undefined;
        }),
      ),
    });
  }),
);
