import {
  type CabriCodeEnvironmentThreadLinksInput,
  type CabriCodeEnvironmentThreadLinksResult,
  type CabriCodeConflictError,
  type CabriCodeAuthError,
  CabriCodeForbiddenError,
  type CabriCodeIssueCreateInput,
  type CabriCodeIssueDetail,
  type CabriCodeIssueKey,
  type CabriCodeIssueListQuery,
  type CabriCodeIssuePage,
  type CabriCodeIssueScope,
  type CabriCodeIssueScopeCreateInput,
  type CabriCodeIssueScopeKey,
  type CabriCodeIssueScopeList,
  type CabriCodeIssueSummary,
  type CabriCodeIssueThreadLink,
  type CabriCodeIssueThreadLinkInput,
  type CabriCodeIssueUpdateInput,
  CabriCodeNotFoundError,
  type CabriCodeOrgId,
  type CabriCodeRepoBinding,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  IssueActor,
  IssueCandidates,
  IssueComment,
  IssueCommentsPage,
  IssueCreateResult,
  IssueEvent,
  IssueReaction,
  IssueReactionInput,
  IssueTemplateList,
} from "@t3tools/contracts/issue";
import { and, asc, count, desc, eq, ilike, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { type AuditHeaders, recordAudit } from "../auth/audit.ts";
import { isActiveUser } from "../auth/organizations.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import { member, user } from "../persistence/auth-schema.ts";
import {
  decodeCursor,
  encodeCursor,
  InstantCursor,
  InstantText,
  likePattern,
  Uuid,
} from "../persistence/paging.ts";
import {
  environmentLinks,
  issueAssignees,
  issueComments,
  issueEvents,
  issueLabelAssignments,
  issueLabels,
  issueReactions,
  issueRepoBindings,
  issues,
  issueScopes,
  issueTemplateLabels,
  issueTemplates,
  issueThreadLinks,
} from "../persistence/schema.ts";
import { auditDispatches, type DispatchedIssue, issueKeyOf, queueTriggered } from "./dispatches.ts";
import * as IssueAccess from "./IssueAccess.ts";
import * as IssueStream from "./IssueStream.ts";
import { insertScope, keyTaken, lockWritableScope, scopeArchived } from "./scopes.ts";

const COMMENTS_PER_PAGE = 50;
const MAX_EVENTS = 200;
const MAX_CANDIDATES = 100;

type Principal = IssueAccess.Principal;
type IssueParams = {
  readonly scopeKey: CabriCodeIssueScopeKey;
  readonly issueKey: CabriCodeIssueKey;
};
type ReadError =
  | CabriCodeNotFoundError
  | CabriCodeValidationError
  /** Of the API key or the sign-in: every role may read. */
  | CabriCodeForbiddenError
  | CabriCodeAuthError
  | CloudDb.CloudDbError;
type WriteError = ReadError;

/** The native issue tracker. Every method checks the caller's current role first. */
export class Issues extends Context.Service<
  Issues,
  {
    readonly listScopes: (
      principal: Principal,
    ) => Effect.Effect<
      CabriCodeIssueScopeList,
      CabriCodeForbiddenError | CabriCodeAuthError | CloudDb.CloudDbError
    >;
    readonly createScope: (
      principal: Principal,
      orgId: string,
      input: CabriCodeIssueScopeCreateInput,
      headers: AuditHeaders,
    ) => Effect.Effect<CabriCodeIssueScope, WriteError | CabriCodeConflictError>;
    readonly listRepoBindings: (
      principal: Principal,
      orgId: string,
    ) => Effect.Effect<ReadonlyArray<CabriCodeRepoBinding>, ReadError>;
    readonly setRepoBinding: (
      principal: Principal,
      orgId: string,
      input: CabriCodeRepoBinding,
      headers: AuditHeaders,
    ) => Effect.Effect<void, WriteError>;
    readonly removeRepoBinding: (
      principal: Principal,
      orgId: string,
      canonicalRepoKey: string,
      headers: AuditHeaders,
    ) => Effect.Effect<void, WriteError>;
    readonly list: (
      principal: Principal,
      scopeKey: CabriCodeIssueScopeKey,
      query: CabriCodeIssueListQuery,
    ) => Effect.Effect<CabriCodeIssuePage, ReadError>;
    readonly get: (
      principal: Principal,
      params: IssueParams,
    ) => Effect.Effect<CabriCodeIssueDetail, ReadError>;
    readonly create: (
      principal: Principal,
      scopeKey: CabriCodeIssueScopeKey,
      input: CabriCodeIssueCreateInput,
    ) => Effect.Effect<IssueCreateResult, WriteError>;
    readonly update: (
      principal: Principal,
      params: IssueParams,
      input: CabriCodeIssueUpdateInput,
    ) => Effect.Effect<void, WriteError>;
    readonly setState: (
      principal: Principal,
      params: IssueParams,
      state: string,
    ) => Effect.Effect<void, WriteError>;
    readonly comments: (
      principal: Principal,
      params: IssueParams,
      cursor: string,
    ) => Effect.Effect<IssueCommentsPage, ReadError>;
    readonly comment: (
      principal: Principal,
      params: IssueParams,
      body: string,
    ) => Effect.Effect<void, WriteError>;
    readonly setReaction: (
      principal: Principal,
      params: IssueParams,
      input: Pick<IssueReactionInput, "subjectId" | "content" | "reacted">,
    ) => Effect.Effect<void, WriteError>;
    readonly candidates: (
      principal: Principal,
      scopeKey: CabriCodeIssueScopeKey,
      query: string | undefined,
    ) => Effect.Effect<IssueCandidates, ReadError>;
    readonly listTemplates: (
      principal: Principal,
      scopeKey: CabriCodeIssueScopeKey,
    ) => Effect.Effect<IssueTemplateList, ReadError>;
    readonly threadLinks: (
      principal: Principal,
      params: IssueParams,
    ) => Effect.Effect<ReadonlyArray<CabriCodeIssueThreadLink>, ReadError>;
    readonly linkThread: (
      principal: Principal,
      params: IssueParams,
      input: CabriCodeIssueThreadLinkInput,
    ) => Effect.Effect<void, WriteError>;
    readonly unlinkThread: (
      principal: Principal,
      params: IssueParams,
      input: Pick<CabriCodeIssueThreadLinkInput, "environmentId" | "threadId">,
    ) => Effect.Effect<void, WriteError>;
    readonly syncThreadLinks: (
      principal: Principal,
      orgId: string,
      environmentId: EnvironmentId,
      links: CabriCodeEnvironmentThreadLinksInput["links"],
    ) => Effect.Effect<CabriCodeEnvironmentThreadLinksResult, WriteError>;
  }
>()("@cabricode/cloud/issues/Issues") {}

// Cursors

/** Of the `integer` column. */
const MAX_ISSUE_NUMBER = 0x7fff_ffff;
const ListCursor = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Literal(1),
    sort: Schema.Literals(["updated", "created"]),
    at: InstantText,
    number: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_ISSUE_NUMBER })),
  }),
);
const encodeListCursor = encodeCursor(ListCursor);
const encodeCommentCursor = encodeCursor(InstantCursor);

// Rows

const isUuid = Schema.is(Uuid);
const lower = (value: string) => value.trim().toLowerCase();

/** Case-insensitively unique, first spelling wins. Sorted, so concurrent writers lock alike. */
const distinct = (names: ReadonlyArray<string>) =>
  [...new Map(names.map((name) => [lower(name), name.trim()] as const).toReversed())]
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([, name]) => name);

const actorColumns = { login: user.email, name: user.name, avatarUrl: user.image };
/** Null once the account was deleted: the left join then finds nobody. */
const toActor = (row: { [K in keyof typeof actorColumns]: string | null } | null) =>
  row?.login ? ({ ...row, login: row.login } satisfies IssueActor) : null;

type IssueRow = typeof issues.$inferSelect;

const stateOf = (row: IssueRow) => ({
  category: row.stateCategory,
  name: row.stateName,
  ...(row.closeReason ? { closeReason: row.closeReason } : {}),
});

const groupBy = <Row extends { readonly issueId: string }>(rows: ReadonlyArray<Row>) =>
  Map.groupBy(rows, (row) => row.issueId);

const loadSummaries = async (
  tx: CloudDb.CloudDatabase,
  scopeKey: string,
  rows: ReadonlyArray<{ readonly issue: IssueRow; readonly author: Parameters<typeof toActor>[0] }>,
  issueUrl: (key: string) => string,
): Promise<ReadonlyArray<CabriCodeIssueSummary>> => {
  const ids = rows.map(({ issue }) => issue.id);
  if (ids.length === 0) return [];
  const labels = groupBy(
    await tx
      .select({
        issueId: issueLabelAssignments.issueId,
        name: issueLabels.name,
        color: issueLabels.color,
      })
      .from(issueLabelAssignments)
      .innerJoin(issueLabels, eq(issueLabels.id, issueLabelAssignments.labelId))
      .where(inArray(issueLabelAssignments.issueId, ids))
      .orderBy(asc(issueLabels.name)),
  );
  const assignees = groupBy(
    await tx
      .select({ issueId: issueAssignees.issueId, ...actorColumns })
      .from(issueAssignees)
      .innerJoin(user, eq(user.id, issueAssignees.userId))
      .where(inArray(issueAssignees.issueId, ids))
      .orderBy(asc(user.email)),
  );
  const comments = new Map(
    (
      await tx
        .select({ issueId: issueComments.issueId, count: count() })
        .from(issueComments)
        .where(inArray(issueComments.issueId, ids))
        .groupBy(issueComments.issueId)
    ).map((row) => [row.issueId, row.count]),
  );
  return rows.map(({ issue, author }) => {
    const key = `${scopeKey}-${issue.number}`;
    return {
      key,
      displayKey: key,
      title: issue.title,
      url: issueUrl(key),
      author: toActor(author),
      state: stateOf(issue),
      createdAt: issue.createdAt.toISOString(),
      updatedAt: issue.updatedAt.toISOString(),
      closedAt: issue.closedAt?.toISOString() ?? null,
      assignees: (assignees.get(issue.id) ?? []).map(({ issueId: _, ...actor }) => actor),
      labels: (labels.get(issue.id) ?? []).map(({ name, color }) => ({ name, color })),
      commentCount: comments.get(issue.id) ?? 0,
    };
  });
};

/** Reactions of the issue itself under `null`, and of each comment under its id. */
const loadReactions = async (
  tx: CloudDb.CloudDatabase,
  issueId: string,
  viewer: string,
): Promise<ReadonlyMap<string | null, ReadonlyArray<IssueReaction>>> => {
  const rows = await tx
    .select({
      subject: issueReactions.commentId,
      content: issueReactions.content,
      login: user.email,
    })
    .from(issueReactions)
    .innerJoin(user, eq(user.id, issueReactions.userId))
    .where(eq(issueReactions.issueId, issueId))
    .orderBy(asc(issueReactions.createdAt));
  return new Map(
    [...Map.groupBy(rows, (row) => row.subject)].map(([subject, own]) => [
      subject,
      [...Map.groupBy(own, (row) => row.content)].map(([content, reactions]) => ({
        content,
        count: reactions.length,
        actors: reactions.map(({ login }) => login).filter((login) => login !== viewer),
        viewerHasReacted: reactions.some(({ login }) => login === viewer),
      })),
    ]),
  );
};

/** The newest comments before `cursor`, oldest first; the next cursor leads to older ones. */
const loadComments = async (
  tx: CloudDb.CloudDatabase,
  issueId: string,
  viewer: string,
  before?: typeof InstantCursor.Type,
): Promise<IssueCommentsPage> => {
  const rows = await tx
    .select({
      id: issueComments.id,
      body: issueComments.body,
      createdAt: issueComments.createdAt,
      author: actorColumns,
    })
    .from(issueComments)
    .leftJoin(user, eq(user.id, issueComments.authorUserId))
    .where(
      and(
        eq(issueComments.issueId, issueId),
        before &&
          sql`(${issueComments.createdAt}, ${issueComments.id}) < (${before.at}::timestamptz, ${before.id}::uuid)`,
      ),
    )
    .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
    .limit(COMMENTS_PER_PAGE + 1);
  const page = rows.slice(0, COMMENTS_PER_PAGE);
  const oldest = page.at(-1);
  const reactions = await loadReactions(tx, issueId, viewer);
  return {
    comments: page
      .map(({ id, body, createdAt, author }): IssueComment => ({
        id,
        body,
        author: toActor(author),
        createdAt: createdAt.toISOString(),
        url: null,
        reactions: reactions.get(id) ?? [],
      }))
      .toReversed(),
    nextCursor:
      rows.length > page.length && oldest
        ? encodeCommentCursor({ v: 1, at: oldest.createdAt.toISOString(), id: oldest.id })
        : null,
  };
};

/** Labels are created by naming them, as people expect from typing one into the composer. */
const ensureLabels = async (
  tx: CloudDb.CloudDatabase,
  scopeId: string,
  requested: ReadonlyArray<string>,
) => {
  const names = distinct(requested);
  if (names.length === 0) return [];
  await tx
    .insert(issueLabels)
    .values(names.map((name) => ({ scopeId, name })))
    .onConflictDoNothing();
  return tx
    .select({ id: issueLabels.id, name: issueLabels.name })
    .from(issueLabels)
    .where(
      and(
        eq(issueLabels.scopeId, scopeId),
        inArray(sql`lower(${issueLabels.name})`, names.map(lower)),
      ),
    );
};

const resolveAssignees = async (
  tx: CloudDb.CloudDatabase,
  orgId: string,
  requested: ReadonlyArray<string>,
) => {
  const logins = distinct(requested);
  if (logins.length === 0) return [];
  const rows = await tx
    .select({ id: user.id, name: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(
      and(eq(member.organizationId, orgId), inArray(sql`lower(${user.email})`, logins.map(lower))),
    );
  const missing = logins.find((login) => !rows.some((row) => lower(row.name) === lower(login)));
  if (missing) {
    throw new CabriCodeValidationError({
      detail: `${missing} is not a member of this organization.`,
    });
  }
  return rows;
};

/** The one issue `issueKey` names in this scope, or a refusal. */
export const findIssue = async (
  tx: CloudDb.CloudDatabase,
  scope: { readonly id: string; readonly key: string },
  issueKey: string,
  lock = false,
): Promise<IssueRow> => {
  const separator = issueKey.lastIndexOf("-");
  const number = Number(issueKey.slice(separator + 1));
  const query = tx
    .select()
    .from(issues)
    .where(and(eq(issues.scopeId, scope.id), eq(issues.number, number)))
    .$dynamic();
  const [row] =
    issueKey.slice(0, separator) === scope.key && number <= MAX_ISSUE_NUMBER
      ? await (lock ? query.for("update") : query)
      : [];
  if (!row) throw new CabriCodeNotFoundError({ detail: `${issueKey} was not found.` });
  return row;
};

interface NewIssue {
  readonly title: string;
  readonly body: string;
  readonly labels: ReadonlyArray<string>;
  readonly assigneeIds?: ReadonlyArray<string>;
  readonly externalLinks?: ReadonlyArray<string>;
  readonly authorUserId: string | null;
}

/** Files an issue. Whoever calls it queues what the scope's rules say, and then tells the org. */
export const insertIssue = async (
  tx: CloudDb.CloudDatabase,
  scopeId: string,
  input: NewIssue,
): Promise<DispatchedIssue> => {
  // Locks the scope until commit, so numbers have no gaps and no repeats.
  const [scope] = await tx
    .update(issueScopes)
    .set({ nextIssueNumber: sql`${issueScopes.nextIssueNumber} + 1` })
    .where(eq(issueScopes.id, scopeId))
    .returning();
  const { nextIssueNumber, workflowStates: states, archivedAt, orgId } = scope!;
  if (archivedAt !== null) throw scopeArchived();
  const state = states.find(({ category }) => category === "open") ?? states[0]!;
  const [issue] = await tx
    .insert(issues)
    .values({
      orgId,
      scopeId,
      number: nextIssueNumber - 1,
      title: input.title,
      body: input.body,
      stateName: state.name,
      stateCategory: state.category,
      authorUserId: input.authorUserId,
      ...(input.externalLinks && { externalLinks: input.externalLinks }),
    })
    .returning();
  const issueId = issue!.id;
  const labels = await ensureLabels(tx, scopeId, input.labels);
  if (labels.length > 0) {
    await tx
      .insert(issueLabelAssignments)
      .values(labels.map((label) => ({ issueId, labelId: label.id })));
  }
  if (input.assigneeIds && input.assigneeIds.length > 0) {
    await tx
      .insert(issueAssignees)
      .values(input.assigneeIds.map((userId) => ({ issueId, userId })));
  }
  return { scope: scope!, issue: issue!, labels: labels.map(({ name }) => name) };
};

/** A machine acts as its owner; the entry still says that it was the machine. */
const machineOf = ({ environment }: Principal) =>
  environment === null ? {} : { environmentId: environment.environmentId };
const auditedBy = (principal: Principal, orgId: string, headers: AuditHeaders) => ({
  orgId,
  actorUserId: principal.userId,
  metadata: machineOf(principal),
  headers,
});

const isRefusal = Schema.is(Schema.Union([CabriCodeNotFoundError, CabriCodeValidationError]));
const isWriteRefusal = Schema.is(
  Schema.Union([CabriCodeNotFoundError, CabriCodeValidationError, CabriCodeForbiddenError]),
);

export const layer = Layer.effect(
  Issues,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const { publicOrigin } = yield* CloudConfig.CloudConfig;
    const access = yield* IssueAccess.IssueAccess;
    const stream = yield* IssueStream.IssueStream;
    const links = yield* EnvironmentLinks.EnvironmentLinks;

    const readScope = (principal: Principal, scopeKey: CabriCodeIssueScopeKey) =>
      access.requireIssueAccess(principal, scopeKey, "read");

    const issueUrl = (key: string) => `${publicOrigin}/cabricode/issue/${key}`;

    /** A refusal thrown in the body rolls back and arrives as itself. */
    const transaction = <A>(operation: string, body: (tx: CloudDb.CloudDatabase) => Promise<A>) =>
      db
        .transaction(operation, body)
        .pipe(
          Effect.mapError((error): ReadError => (isRefusal(error.cause) ? error.cause : error)),
        );
    /** The same for a change, which an archived scope refuses. */
    const writeTransaction = <A>(
      operation: string,
      body: (tx: CloudDb.CloudDatabase) => Promise<A>,
    ) =>
      db
        .transaction(operation, body)
        .pipe(
          Effect.mapError((error): WriteError =>
            isWriteRefusal(error.cause) ? error.cause : error,
          ),
        );

    /** Changes one issue under a row lock, then tells the org's clients to read it again. */
    const change = Effect.fn("Issues.change")(function* (
      principal: Principal,
      { scopeKey, issueKey }: IssueParams,
      type: "issue" | "thread-links",
      body: (
        tx: CloudDb.CloudDatabase,
        issue: IssueRow,
        scope: IssueAccess.IssueScopeAccess["scope"],
      ) => Promise<void>,
    ) {
      const { scope } = yield* access.requireIssueAccess(principal, scopeKey, "write");
      yield* writeTransaction("change-issue", async (tx) => {
        const current = await lockWritableScope(tx, scope.id);
        await body(tx, await findIssue(tx, current, issueKey, true), current);
      });
      yield* stream.publish(scope.orgId, [{ type, scopeKey, issueKey }]);
    });

    /** A thread is on a machine, and only that machine or its owner may speak for it. */
    const requireOwnEnvironment = Effect.fn("Issues.requireOwnEnvironment")(function* (
      { userId, environment }: Principal,
      environmentId: string,
      orgId: string,
    ) {
      const linkedOrgId = environment
        ? environment.environmentId === environmentId && environment.orgId
        : (yield* links.getForUser({ userId, environmentId }))?.orgId;
      if (linkedOrgId !== orgId) {
        return yield* new CabriCodeForbiddenError({
          detail: "Only a machine you linked to this organization can link its threads.",
        });
      }
    });

    const recordEvents = async (
      tx: CloudDb.CloudDatabase,
      issueId: string,
      actorUserId: string,
      events: ReadonlyArray<Pick<IssueEvent, "kind" | "detail">>,
    ) => {
      if (events.length === 0) return;
      await tx
        .insert(issueEvents)
        .values(events.map((event) => ({ issueId, actorUserId, ...event })));
    };

    return Issues.of({
      listScopes: Effect.fn("Issues.listScopes")(function* (principal) {
        const orgs = yield* access.listOrgs(principal);
        const [me] = yield* db.run("find-viewer", (tx) =>
          tx.select({ email: user.email }).from(user).where(eq(user.id, principal.userId)),
        );
        // Deleted since its credential was checked a moment ago.
        if (!me) return yield* Effect.die("The caller's account no longer exists");
        const rows =
          orgs.length === 0
            ? []
            : yield* db.run("list-issue-scopes", (tx) =>
                tx
                  .select({
                    key: issueScopes.key,
                    name: issueScopes.name,
                    orgId: sql<CabriCodeOrgId>`${issueScopes.orgId}`,
                  })
                  .from(issueScopes)
                  .where(
                    and(
                      inArray(
                        issueScopes.orgId,
                        orgs.map(({ org }) => org.id),
                      ),
                      isNull(issueScopes.archivedAt),
                    ),
                  )
                  .orderBy(asc(issueScopes.key)),
              );
        return { viewer: me.email, scopes: rows };
      }),

      createScope: Effect.fn("Issues.createScope")(function* (principal, orgId, input, headers) {
        const { org } = yield* access.requireOrg(principal, orgId, "manage");
        const created = yield* db.transaction("create-issue-scope", (tx) =>
          insertScope(tx, org.id, input, auditedBy(principal, orgId, headers)),
        );
        if (created === null) return yield* keyTaken(input.key);
        return { ...input, orgId: org.id };
      }),

      listRepoBindings: Effect.fn("Issues.listRepoBindings")(function* (principal, orgId) {
        yield* access.requireOrg(principal, orgId, "read");
        const rows = yield* db.run("list-repo-bindings", (tx) =>
          tx
            .select({
              canonicalRepoKey: issueRepoBindings.canonicalRepoKey,
              scopeKey: issueScopes.key,
            })
            .from(issueRepoBindings)
            .innerJoin(issueScopes, eq(issueScopes.id, issueRepoBindings.scopeId))
            .where(and(eq(issueRepoBindings.orgId, orgId), isNull(issueScopes.archivedAt)))
            .orderBy(asc(issueRepoBindings.canonicalRepoKey)),
        );
        return rows;
      }),

      setRepoBinding: Effect.fn("Issues.setRepoBinding")(
        function* (principal, orgId, input, headers) {
          yield* access.requireOrg(principal, orgId, "manage");
          yield* transaction("set-repo-binding", async (tx) => {
            const [scope] = await tx
              .select({ id: issueScopes.id, archivedAt: issueScopes.archivedAt })
              .from(issueScopes)
              .where(and(eq(issueScopes.orgId, orgId), eq(issueScopes.key, input.scopeKey)))
              .for("key share");
            if (!scope) {
              throw new CabriCodeValidationError({
                detail: `${input.scopeKey} is not an issue scope of this organization.`,
              });
            }
            if (scope.archivedAt !== null) {
              throw new CabriCodeValidationError({ detail: `${input.scopeKey} is archived.` });
            }
            await tx
              .insert(issueRepoBindings)
              .values({ orgId, canonicalRepoKey: input.canonicalRepoKey, scopeId: scope.id })
              .onConflictDoUpdate({
                target: [issueRepoBindings.orgId, issueRepoBindings.canonicalRepoKey],
                set: { scopeId: scope.id },
              });
            await recordAudit(tx, {
              ...auditedBy(principal, orgId, headers),
              action: "repo_binding.set",
              targetType: "repository",
              targetId: input.canonicalRepoKey,
              metadata: { ...machineOf(principal), scopeKey: input.scopeKey },
            });
          });
        },
      ),

      removeRepoBinding: Effect.fn("Issues.removeRepoBinding")(
        function* (principal, orgId, canonicalRepoKey, headers) {
          yield* access.requireOrg(principal, orgId, "manage");
          yield* db.transaction("remove-repo-binding", async (tx) => {
            const removed = await tx
              .delete(issueRepoBindings)
              .where(
                and(
                  eq(issueRepoBindings.orgId, orgId),
                  eq(issueRepoBindings.canonicalRepoKey, canonicalRepoKey),
                ),
              )
              .returning({ scopeId: issueRepoBindings.scopeId });
            if (removed.length === 0) return;
            await recordAudit(tx, {
              ...auditedBy(principal, orgId, headers),
              action: "repo_binding.removed",
              targetType: "repository",
              targetId: canonicalRepoKey,
            });
          });
        },
      ),

      list: Effect.fn("Issues.list")(function* (principal, scopeKey, query) {
        const { scope, viewer } = yield* readScope(principal, scopeKey);
        const after =
          query.cursor === undefined ? undefined : yield* decodeCursor(ListCursor, query.cursor);
        if (after && after.sort !== query.sort) {
          return yield* new CabriCodeValidationError({
            detail: "The page cursor belongs to a listing in another order.",
          });
        }
        const sortedBy = query.sort === "updated" ? issues.updatedAt : issues.createdAt;
        const isAssigned = (who: SQL) => sql`exists (
          select 1 from ${issueAssignees} join ${user} on ${user.id} = ${issueAssignees.userId}
          where ${issueAssignees.issueId} = ${issues.id} and ${who})`;
        const involvement = {
          all: undefined,
          assigned: isAssigned(eq(user.id, principal.userId)),
          authored: eq(issues.authorUserId, principal.userId),
          mentioned: or(
            ilike(issues.body, likePattern(`@${viewer}`)),
            sql`exists (
              select 1 from ${issueComments} where ${issueComments.issueId} = ${issues.id} and (
                ${issueComments.authorUserId} = ${principal.userId}
                or ${issueComments.body} ilike ${likePattern(`@${viewer}`)}))`,
          ),
        }[query.involvement];
        // `12`, `#12` and `WEB-12` all name an issue of this scope.
        const number = new RegExp(`^(?:#|${scope.key}-)?(\\d{1,9})$`, "i").exec(query.query ?? "");
        const hasLabel = (name: string) => sql`exists (
          select 1 from ${issueLabelAssignments}
          join ${issueLabels} on ${issueLabels.id} = ${issueLabelAssignments.labelId}
          where ${issueLabelAssignments.issueId} = ${issues.id}
            and lower(${issueLabels.name}) = ${lower(name)})`;

        return yield* db.run("list-issues", async (tx) => {
          const rows = await tx
            .select({ issue: issues, author: actorColumns })
            .from(issues)
            .leftJoin(user, eq(user.id, issues.authorUserId))
            .where(
              and(
                eq(issues.scopeId, scope.id),
                isNull(issues.archivedAt),
                query.state === "all" ? undefined : eq(issues.stateCategory, query.state),
                involvement,
                // shortcut: scans the scope; add a pg_trgm index if one grows past ~50k issues.
                query.query === undefined
                  ? undefined
                  : or(
                      ilike(issues.title, likePattern(query.query)),
                      ilike(issues.body, likePattern(query.query)),
                      number ? eq(issues.number, Number(number[1])) : undefined,
                    ),
                ...(query.labels ?? []).map(hasLabel),
                query.assignee === undefined
                  ? undefined
                  : isAssigned(sql`lower(${user.email}) = ${lower(query.assignee)}`),
                after &&
                  sql`(${sortedBy}, ${issues.number}) < (${after.at}::timestamptz, ${after.number})`,
              ),
            )
            .orderBy(desc(sortedBy), desc(issues.number))
            .limit(query.limit + 1);
          const page = rows.slice(0, query.limit);
          const last = page.at(-1)?.issue;
          return {
            items: await loadSummaries(tx, scope.key, page, issueUrl),
            nextCursor:
              rows.length > page.length && last
                ? encodeListCursor({
                    v: 1,
                    sort: query.sort,
                    at: (query.sort === "updated" ? last.updatedAt : last.createdAt).toISOString(),
                    number: last.number,
                  })
                : null,
          };
        });
      }),

      get: Effect.fn("Issues.get")(function* (principal, { scopeKey, issueKey }) {
        const { scope, viewer, org } = yield* readScope(principal, scopeKey);
        // One snapshot, so the counts, comments and events agree.
        return yield* transaction("get-issue", async (tx) => {
          const issue = await findIssue(tx, scope, issueKey);
          const [author] = issue.authorUserId
            ? await tx.select(actorColumns).from(user).where(eq(user.id, issue.authorUserId))
            : [];
          const [summary] = await loadSummaries(
            tx,
            scope.key,
            [{ issue, author: author ?? null }],
            issueUrl,
          );
          const page = await loadComments(tx, issue.id, viewer);
          const reactions = await loadReactions(tx, issue.id, viewer);
          const events = await tx
            .select({
              id: issueEvents.id,
              kind: issueEvents.kind,
              detail: issueEvents.detail,
              createdAt: issueEvents.createdAt,
              actor: actorColumns,
            })
            .from(issueEvents)
            .leftJoin(user, eq(user.id, issueEvents.actorUserId))
            .where(eq(issueEvents.issueId, issue.id))
            .orderBy(desc(issueEvents.createdAt), desc(issueEvents.id))
            .limit(MAX_EVENTS);
          const writable = IssueAccess.canWrite(org.role) && scope.archivedAt === null;
          return {
            ...summary!,
            body: issue.body,
            viewer,
            viewerPermissions: {
              setState: writable,
              comment: writable,
              edit: writable,
              labels: writable,
              assignees: writable,
            },
            states: scope.workflowStates,
            reactions: reactions.get(null) ?? [],
            comments: page.comments,
            commentsCursor: page.nextCursor,
            events: events
              .map(({ actor, createdAt, ...event }) => ({
                ...event,
                actor: toActor(actor),
                createdAt: createdAt.toISOString(),
              }))
              .toReversed(),
            linkedPullRequests: [],
            externalLinks: issue.externalLinks,
          };
        });
      }),

      create: Effect.fn("Issues.create")(function* (principal, scopeKey, input) {
        const { scope } = yield* access.requireIssueAccess(principal, scopeKey, "write");
        const key = yield* writeTransaction("create-issue", async (tx) => {
          const assignees = await resolveAssignees(tx, scope.orgId, input.assignees);
          const created = await insertIssue(tx, scope.id, {
            ...input,
            assigneeIds: assignees.map(({ id }) => id),
            authorUserId: principal.userId,
          });
          const queued = await queueTriggered(tx, created, "issue_created", principal.userId);
          await auditDispatches(tx, created, queued);
          return issueKeyOf(created);
        });
        yield* stream.publish(scope.orgId, [{ type: "issue", scopeKey, issueKey: key }]);
        return { key, displayKey: key, url: issueUrl(key) };
      }),

      update: Effect.fn("Issues.update")(function* (principal, params, input) {
        if (Object.values(input).every((value) => value === undefined)) {
          return yield* new CabriCodeValidationError({ detail: "There is nothing to change." });
        }
        yield* change(principal, params, "issue", async (tx, issue, scope) => {
          const events: Array<Pick<IssueEvent, "kind" | "detail">> = [];
          let labels: ReadonlyArray<string> = [];
          let labelsAdded: ReadonlyArray<string> = [];
          if (input.labels) {
            const next = await ensureLabels(tx, scope.id, input.labels);
            const current = await tx
              .select({ id: issueLabels.id, name: issueLabels.name })
              .from(issueLabelAssignments)
              .innerJoin(issueLabels, eq(issueLabels.id, issueLabelAssignments.labelId))
              .where(eq(issueLabelAssignments.issueId, issue.id));
            const { added, removed } = difference(current, next);
            labels = next.map(({ name }) => name);
            labelsAdded = added.map(({ name }) => name);
            if (removed.length > 0) {
              await tx.delete(issueLabelAssignments).where(
                and(
                  eq(issueLabelAssignments.issueId, issue.id),
                  inArray(
                    issueLabelAssignments.labelId,
                    removed.map(({ id }) => id),
                  ),
                ),
              );
            }
            if (added.length > 0) {
              await tx
                .insert(issueLabelAssignments)
                .values(added.map(({ id }) => ({ issueId: issue.id, labelId: id })));
            }
            events.push(
              ...added.map(({ name }) => ({ kind: "labeled" as const, detail: name })),
              ...removed.map(({ name }) => ({ kind: "unlabeled" as const, detail: name })),
            );
          }
          if (input.assignees) {
            const current = await tx
              .select({ id: user.id, name: user.email })
              .from(issueAssignees)
              .innerJoin(user, eq(user.id, issueAssignees.userId))
              .where(eq(issueAssignees.issueId, issue.id));
            // Someone who has since left the org may stay assigned, but not be added again.
            const kept = current.filter(({ name }) =>
              input.assignees!.some((login) => lower(login) === lower(name)),
            );
            const joined = await resolveAssignees(
              tx,
              scope.orgId,
              input.assignees.filter(
                (login) => !kept.some(({ name }) => lower(name) === lower(login)),
              ),
            );
            const { added, removed } = difference(current, [...kept, ...joined]);
            if (removed.length > 0) {
              await tx.delete(issueAssignees).where(
                and(
                  eq(issueAssignees.issueId, issue.id),
                  inArray(
                    issueAssignees.userId,
                    removed.map(({ id }) => id),
                  ),
                ),
              );
            }
            if (added.length > 0) {
              await tx
                .insert(issueAssignees)
                .values(added.map(({ id }) => ({ issueId: issue.id, userId: id })));
            }
            events.push(
              ...added.map(({ name }) => ({ kind: "assigned" as const, detail: name })),
              ...removed.map(({ name }) => ({ kind: "unassigned" as const, detail: name })),
            );
          }
          if (input.title !== undefined && input.title !== issue.title) {
            events.push({ kind: "renamed", detail: input.title });
          }
          await tx
            .update(issues)
            .set({
              ...(input.title === undefined ? {} : { title: input.title }),
              ...(input.body === undefined ? {} : { body: input.body }),
              ...(input.externalLinks && { externalLinks: input.externalLinks }),
              updatedAt: sql`now()`,
            })
            .where(eq(issues.id, issue.id));
          await recordEvents(tx, issue.id, principal.userId, events);
          const updated = {
            scope,
            issue: { ...issue, title: input.title ?? issue.title, body: input.body ?? issue.body },
            labels,
          };
          const queued = await queueTriggered(tx, updated, { labelsAdded }, principal.userId);
          await auditDispatches(tx, updated, queued);
        });
      }),

      setState: Effect.fn("Issues.setState")(function* (principal, params, name) {
        yield* change(principal, params, "issue", async (tx, issue, scope) => {
          const state = scope.workflowStates.find((candidate) => candidate.name === name);
          if (!state) {
            throw new CabriCodeValidationError({ detail: `${scope.key} has no state "${name}".` });
          }
          if (state.name === issue.stateName) return;
          const crossed = state.category !== issue.stateCategory;
          await tx
            .update(issues)
            .set({
              stateName: state.name,
              stateCategory: state.category,
              closeReason: state.closeReason ?? null,
              updatedAt: sql`now()`,
              ...(crossed && { closedAt: state.category === "closed" ? sql`now()` : null }),
            })
            .where(eq(issues.id, issue.id));
          await recordEvents(tx, issue.id, principal.userId, [
            {
              kind: !crossed
                ? "state-changed"
                : state.category === "closed"
                  ? "closed"
                  : "reopened",
              detail: state.name,
            },
          ]);
        });
      }),

      comments: Effect.fn("Issues.comments")(function* (principal, { scopeKey, issueKey }, cursor) {
        const { scope, viewer } = yield* readScope(principal, scopeKey);
        const before = yield* decodeCursor(InstantCursor, cursor);
        return yield* transaction("list-issue-comments", async (tx) =>
          loadComments(tx, (await findIssue(tx, scope, issueKey)).id, viewer, before),
        );
      }),

      comment: Effect.fn("Issues.comment")(function* (principal, params, body) {
        if (body.trim() === "") {
          return yield* new CabriCodeValidationError({ detail: "The comment is empty." });
        }
        yield* change(principal, params, "issue", async (tx, issue) => {
          await tx
            .insert(issueComments)
            .values({ issueId: issue.id, authorUserId: principal.userId, body });
          await tx
            .update(issues)
            .set({ updatedAt: sql`now()` })
            .where(eq(issues.id, issue.id));
        });
      }),

      setReaction: Effect.fn("Issues.setReaction")(function* (principal, params, input) {
        yield* change(principal, params, "issue", async (tx, issue) => {
          const commentId = input.subjectId ?? null;
          if (commentId !== null) {
            const [comment] = isUuid(commentId)
              ? await tx
                  .select({ id: issueComments.id })
                  .from(issueComments)
                  .where(and(eq(issueComments.id, commentId), eq(issueComments.issueId, issue.id)))
              : [];
            if (!comment) throw new CabriCodeNotFoundError({ detail: "Comment not found." });
          }
          const reaction = {
            issueId: issue.id,
            commentId,
            userId: principal.userId,
            content: input.content,
          };
          if (input.reacted) {
            await tx.insert(issueReactions).values(reaction).onConflictDoNothing();
            return;
          }
          await tx
            .delete(issueReactions)
            .where(
              and(
                eq(issueReactions.issueId, issue.id),
                commentId === null
                  ? isNull(issueReactions.commentId)
                  : eq(issueReactions.commentId, commentId),
                eq(issueReactions.userId, principal.userId),
                eq(issueReactions.content, input.content),
              ),
            );
        });
      }),

      candidates: Effect.fn("Issues.candidates")(function* (principal, scopeKey, query) {
        const { scope } = yield* readScope(principal, scopeKey);
        const pattern = query?.trim() ? likePattern(query.trim()) : undefined;
        return yield* db.run("list-issue-candidates", async (tx) => {
          const labels = await tx
            .select({ name: issueLabels.name, color: issueLabels.color })
            .from(issueLabels)
            .where(eq(issueLabels.scopeId, scope.id))
            .orderBy(asc(issueLabels.name))
            .limit(1_000);
          const people = await tx
            .select(actorColumns)
            .from(member)
            .innerJoin(user, eq(user.id, member.userId))
            .where(
              and(
                eq(member.organizationId, scope.orgId),
                isActiveUser,
                pattern === undefined
                  ? undefined
                  : or(ilike(user.name, pattern), ilike(user.email, pattern)),
              ),
            )
            .orderBy(asc(user.email))
            .limit(MAX_CANDIDATES + 1);
          const truncated = people.length > MAX_CANDIDATES;
          return {
            labels: labels.map((label) => ({ ...label, description: null })),
            assignees: people
              .slice(0, MAX_CANDIDATES)
              .map((person) => ({ ...person, id: person.login })),
            assigneeSearch: truncated,
            truncated,
          };
        });
      }),

      listTemplates: Effect.fn("Issues.listTemplates")(function* (principal, scopeKey) {
        const { scope } = yield* readScope(principal, scopeKey);
        return yield* db.run("list-issue-templates", async (tx) => {
          const templates = await tx
            .select()
            .from(issueTemplates)
            .where(eq(issueTemplates.scopeId, scope.id))
            .orderBy(asc(issueTemplates.name), asc(issueTemplates.id));
          const labels = await tx
            .select({ templateId: issueTemplateLabels.templateId, name: issueLabels.name })
            .from(issueTemplateLabels)
            .innerJoin(issueLabels, eq(issueLabels.id, issueTemplateLabels.labelId))
            .where(eq(issueLabels.scopeId, scope.id))
            .orderBy(asc(issueLabels.name));
          return {
            templates: templates.map((template) => ({
              key: template.id,
              name: template.name,
              about: template.description ?? "",
              title: template.titlePrefix ?? "",
              body: template.body,
              labels: labels.flatMap(({ templateId, name }) =>
                templateId === template.id ? [name] : [],
              ),
              assignees: [],
            })),
            blankIssuesEnabled: true,
          };
        });
      }),

      threadLinks: Effect.fn("Issues.threadLinks")(function* (principal, { scopeKey, issueKey }) {
        const { scope } = yield* readScope(principal, scopeKey);
        return yield* transaction("list-thread-links", async (tx) => {
          const issue = await findIssue(tx, scope, issueKey);
          const rows = await tx
            .select({
              environmentId: issueThreadLinks.environmentId,
              threadId: issueThreadLinks.threadId,
              canonicalRepoKey: issueThreadLinks.canonicalRepoKey,
              source: issueThreadLinks.source,
              linkedAt: issueThreadLinks.createdAt,
            })
            .from(issueThreadLinks)
            .where(eq(issueThreadLinks.issueId, issue.id))
            .orderBy(asc(issueThreadLinks.createdAt), asc(issueThreadLinks.threadId));
          if (rows.length === 0) return [];
          // The latest name each machine linked under, also after it was unlinked.
          const labels = await tx
            .selectDistinctOn([environmentLinks.environmentId], {
              environmentId: environmentLinks.environmentId,
              label: environmentLinks.environmentLabel,
            })
            .from(environmentLinks)
            .where(
              and(
                eq(environmentLinks.orgId, issue.orgId),
                inArray(
                  environmentLinks.environmentId,
                  rows.map((row) => row.environmentId),
                ),
              ),
            )
            .orderBy(asc(environmentLinks.environmentId), desc(environmentLinks.createdAt));
          const labelOf = new Map(labels.map((row) => [row.environmentId, row.label]));
          return rows.map((row) => ({
            ...row,
            environmentLabel: labelOf.get(row.environmentId) ?? row.environmentId,
            linkedAt: row.linkedAt.toISOString(),
          }));
        });
      }),

      linkThread: Effect.fn("Issues.linkThread")(function* (principal, params, input) {
        const { scope } = yield* access.requireIssueAccess(principal, params.scopeKey, "write");
        yield* requireOwnEnvironment(principal, input.environmentId, scope.orgId);
        yield* change(principal, params, "thread-links", async (tx, issue) => {
          await tx
            .insert(issueThreadLinks)
            .values({
              ...input,
              issueId: issue.id,
              orgId: issue.orgId,
              linkedByUserId: principal.userId,
            })
            .onConflictDoUpdate({
              target: [
                issueThreadLinks.issueId,
                issueThreadLinks.environmentId,
                issueThreadLinks.threadId,
              ],
              set: { canonicalRepoKey: input.canonicalRepoKey, source: input.source },
            });
        });
      }),

      unlinkThread: Effect.fn("Issues.unlinkThread")(function* (principal, params, input) {
        const { scope } = yield* access.requireIssueAccess(principal, params.scopeKey, "write");
        yield* requireOwnEnvironment(principal, input.environmentId, scope.orgId);
        yield* change(principal, params, "thread-links", async (tx, issue) => {
          await tx
            .delete(issueThreadLinks)
            .where(
              and(
                eq(issueThreadLinks.issueId, issue.id),
                eq(issueThreadLinks.environmentId, input.environmentId),
                eq(issueThreadLinks.threadId, input.threadId),
              ),
            );
        });
      }),

      syncThreadLinks: Effect.fn("Issues.syncThreadLinks")(
        function* (principal, orgId, environmentId, requested) {
          yield* access.requireOrg(principal, orgId, "write");
          yield* requireOwnEnvironment(principal, environmentId, orgId);
          const scopeKeys = [...new Set(requested.map(({ scopeKey }) => scopeKey))];
          const { skipped, changed } = yield* transaction("sync-thread-links", async (tx) => {
            await tx.execute(
              sql`select pg_advisory_xact_lock(hashtextextended(${`${orgId} ${environmentId}`}, 3))`,
            );
            const issueKey = sql<CabriCodeIssueKey>`${issueScopes.key} || '-' || ${issues.number}`;
            const columns = { id: issues.id, scopeKey: issueScopes.key, issueKey };
            const found =
              scopeKeys.length === 0
                ? []
                : await tx
                    .select(columns)
                    .from(issues)
                    .innerJoin(issueScopes, eq(issueScopes.id, issues.scopeId))
                    .where(
                      and(
                        eq(issues.orgId, orgId),
                        // The links of an archived scope stay as they are.
                        isNull(issueScopes.archivedAt),
                        inArray(issueScopes.key, scopeKeys),
                        inArray(
                          issueKey,
                          requested.map((link) => link.issueKey),
                        ),
                      ),
                    );
            const byKey = new Map(
              found.map((issue) => [`${issue.scopeKey}\0${issue.issueKey}`, issue]),
            );
            const wanted = new Map<string, typeof issueThreadLinks.$inferInsert>();
            const missing: Array<CabriCodeEnvironmentThreadLinksResult["skipped"][number]> = [];
            for (const { scopeKey, issueKey: key, ...link } of requested) {
              const issue = byKey.get(`${scopeKey}\0${key}`);
              if (!issue) {
                missing.push({ issueKey: key, threadId: link.threadId });
                continue;
              }
              wanted.set(`${issue.id}\0${link.threadId}`, {
                ...link,
                issueId: issue.id,
                orgId,
                environmentId,
                linkedByUserId: principal.userId,
              });
            }
            const stored = await tx
              .select({ ...columns, threadId: issueThreadLinks.threadId })
              .from(issueThreadLinks)
              .innerJoin(issues, eq(issues.id, issueThreadLinks.issueId))
              .innerJoin(issueScopes, eq(issueScopes.id, issues.scopeId))
              .where(
                and(
                  eq(issueThreadLinks.orgId, orgId),
                  eq(issueThreadLinks.environmentId, environmentId),
                  isNull(issueScopes.archivedAt),
                ),
              );
            const storedKeys = new Set(stored.map((link) => `${link.id}\0${link.threadId}`));
            const stale = stored.filter((link) => !wanted.has(`${link.id}\0${link.threadId}`));
            if (stale.length > 0) {
              await tx.delete(issueThreadLinks).where(
                and(
                  eq(issueThreadLinks.environmentId, environmentId),
                  sql`(${issueThreadLinks.issueId}, ${issueThreadLinks.threadId}) in (${sql.join(
                    stale.map((link) => sql`(${link.id}::uuid, ${link.threadId})`),
                    sql`, `,
                  )})`,
                ),
              );
            }
            if (wanted.size > 0) {
              await tx
                .insert(issueThreadLinks)
                .values([...wanted.values()])
                .onConflictDoUpdate({
                  target: [
                    issueThreadLinks.issueId,
                    issueThreadLinks.environmentId,
                    issueThreadLinks.threadId,
                  ],
                  set: {
                    canonicalRepoKey: sql`excluded.canonical_repo_key`,
                    source: sql`excluded.source`,
                  },
                });
            }
            const newIssueIds = new Set(
              [...wanted].flatMap(([key, link]) => (storedKeys.has(key) ? [] : [link.issueId])),
            );
            const added = found.filter((issue) => newIssueIds.has(issue.id));
            return {
              skipped: missing,
              changed: new Map([...stale, ...added].map((issue) => [issue.id, issue])),
            };
          });
          yield* stream.publish(
            orgId,
            [...changed.values()].map((issue) => ({
              type: "thread-links",
              scopeKey: issue.scopeKey,
              issueKey: issue.issueKey,
            })),
          );
          return { skipped };
        },
      ),
    });
  }),
);

const difference = <Row extends { readonly id: string }>(
  current: ReadonlyArray<Row>,
  next: ReadonlyArray<Row>,
) => ({
  added: next.filter(({ id }) => !current.some((row) => row.id === id)),
  removed: current.filter(({ id }) => !next.some((row) => row.id === id)),
});
