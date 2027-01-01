import * as NodeUtil from "node:util";

import type {
  CabriCodeAdminOrgSkill,
  CabriCodeAdminOrgSkillCreateInput,
  CabriCodeAdminOrgSkillQuery,
  CabriCodeAdminOrgSkillUpdateInput,
} from "@t3tools/contracts/cabricodeAdmin";
import {
  type CabriCodeConflictError,
  type CabriCodeForbiddenError,
  type CabriCodeNotFoundError,
  type CabriCodeOrgId,
  type CabriCodeOrgSkill,
  type CabriCodeOrgSkillList,
  CabriCodeOrgSkillModelPolicy,
  type CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, eq, exists, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  type AdminCaller,
  conflict,
  invalid,
  isForbidden,
  isRefusal,
  lockActiveOrg,
  lockCaller,
  lockMemberships,
  lockTeam,
  makeRequireOrg,
  makeTransaction,
  managesOrg,
  notFound,
} from "../admin/guards.ts";
import { recordAudit } from "../auth/audit.ts";
import * as CloudDb from "../db.ts";
import { isHonoredGrant } from "../environments/EnvironmentGrants.ts";
import * as IssueAccess from "../issues/IssueAccess.ts";
import { likePattern, Uuid } from "../persistence/paging.ts";
import {
  environmentGrants,
  environmentLinks,
  orgSkills,
  teamMembers,
} from "../persistence/schema.ts";
import { isStorableJson } from "../policy/policyDocument.ts";

type ReadError = CabriCodeForbiddenError | CabriCodeNotFoundError | CloudDb.CloudDbError;
type WriteError = ReadError | CabriCodeConflictError | CabriCodeValidationError;

interface SkillTarget {
  readonly orgId: CabriCodeOrgId;
  readonly skillId: string;
}

/** What the digest of a list is of: any change to a skill's text comes with a new version. */
const identityOf = (skills: ReadonlyArray<CabriCodeOrgSkill>) =>
  JSON.stringify(
    skills
      // With the id, because a skill made again under its old slug starts at version 1 as well.
      .map(({ slug, version, kind, id }) => [slug, version, kind, id] as const)
      // Not the database's order, which depends on its collation.
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );

/**
 * The skills, prompts and agent profiles of an org. Whoever manages the org manages all of them,
 * and nothing changes while it is suspended.
 */
export class OrgSkills extends Context.Service<
  OrgSkills,
  {
    /** All that match, by slug. */
    readonly list: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      query: CabriCodeAdminOrgSkillQuery,
    ) => Effect.Effect<ReadonlyArray<CabriCodeAdminOrgSkill>, ReadError>;
    readonly create: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeAdminOrgSkillCreateInput,
    ) => Effect.Effect<CabriCodeAdminOrgSkill, WriteError>;
    readonly update: (
      caller: AdminCaller,
      target: SkillTarget,
      input: CabriCodeAdminOrgSkillUpdateInput,
    ) => Effect.Effect<CabriCodeAdminOrgSkill, WriteError>;
    readonly delete: (caller: AdminCaller, target: SkillTarget) => Effect.Effect<void, WriteError>;
    /**
     * The enabled ones of the whole org and of the principal's teams. A machine counts as its
     * owner, and one that the org owns also as the teams it was granted to.
     */
    readonly listVisible: (
      principal: IssueAccess.Principal,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<CabriCodeOrgSkillList, IssueAccess.AccessError>;
  }
>()("@cabricode/cloud/skills/OrgSkills") {}

const modelPolicyJson = Schema.fromJsonString(CabriCodeOrgSkillModelPolicy);
const decodeModelPolicy = Schema.decodeSync(modelPolicyJson);
const encodeModelPolicy = Schema.encodeSync(modelPolicyJson);

type SkillRow = typeof orgSkills.$inferSelect;
const toSkill = (row: SkillRow): CabriCodeOrgSkill => ({
  id: row.id,
  teamId: row.teamId,
  slug: row.slug,
  name: row.name,
  description: row.description,
  kind: row.kind,
  content: row.content,
  modelPolicy: row.modelPolicyJson === null ? null : decodeModelPolicy(row.modelPolicyJson),
  version: row.version,
  updatedAt: row.updatedAt.toISOString(),
});
const toAdminSkill = (row: SkillRow): CabriCodeAdminOrgSkill => ({
  ...toSkill(row),
  orgId: row.orgId as CabriCodeOrgId,
  enabled: row.enabled,
  createdByUserId: row.createdByUserId,
  updatedByUserId: row.updatedByUserId,
  createdAt: row.createdAt.toISOString(),
});

const toColumns = <Input extends CabriCodeAdminOrgSkillUpdateInput>({
  modelPolicy,
  ...fields
}: Input) => ({
  ...fields,
  ...(modelPolicy !== undefined && {
    // One that says nothing is none.
    modelPolicyJson:
      modelPolicy && Object.values(modelPolicy).some((rule) => rule !== undefined)
        ? encodeModelPolicy(modelPolicy)
        : null,
  }),
});

const refuseUnstorable = (input: CabriCodeAdminOrgSkillUpdateInput) =>
  isStorableJson(JSON.stringify(input))
    ? Effect.void
    : Effect.fail(invalid("The skill contains a character that cannot be stored."));

const isUuid = Schema.is(Uuid);

/** One change to an org's skills at a time, so that no two take one slug. TRD.md, "Lock order". */
const lockForChange = async (
  tx: CloudDb.CloudDatabase,
  caller: AdminCaller,
  orgId: string,
  teamId: string | null | undefined,
) => {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${orgId}, 9))`);
  const refused = await lockActiveOrg(tx, orgId);
  if (refused) return refused;
  await lockMemberships(tx, orgId, [caller.principal.userId]);
  const team = teamId ? await lockTeam(tx, { orgId, teamId }, "share") : null;
  const current = await lockCaller(tx, caller, managesOrg(orgId));
  if (isForbidden(current)) return current;
  // As it is stored: a uuid can be written in more than one way.
  return team === undefined ? notFound("Team") : { teamId: teamId && team!.id };
};

const lockSkill = async (tx: CloudDb.CloudDatabase, { orgId, skillId }: SkillTarget) => {
  if (!isUuid(skillId)) return undefined;
  const [row] = await tx
    .select()
    .from(orgSkills)
    .where(and(eq(orgSkills.id, skillId), eq(orgSkills.orgId, orgId)))
    .for("update");
  return row;
};

const refuseTakenSlug = async (tx: CloudDb.CloudDatabase, orgId: string, slug: string) => {
  const holders = await tx
    .select({ id: orgSkills.id })
    .from(orgSkills)
    .where(and(eq(orgSkills.orgId, orgId), eq(orgSkills.slug, slug)));
  return holders.length > 0
    ? conflict(`Another entry has the slug "${slug}". Choose a different one.`)
    : undefined;
};

/** What decides who gets a skill, and not what it says. */
const UNVERSIONED = new Set(["teamId", "enabled"]);

export const layer = Layer.effect(
  OrgSkills,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const access = yield* IssueAccess.IssueAccess;
    const digest = yield* Digest.Digest;
    const transaction = makeTransaction(db);
    const requireOrg = makeRequireOrg(db);

    /** Never logs the content. */
    const audit = (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      action: "created" | "updated" | "deleted",
      { id, orgId, slug, kind, teamId, version, enabled }: SkillRow,
      metadata: Readonly<Record<string, unknown>> = {},
    ) =>
      recordAudit(tx, {
        action: `org_skill.${action}`,
        orgId,
        actorUserId: caller.principal.userId,
        targetType: "org_skill",
        targetId: id,
        metadata: { skillId: id, slug, kind, teamId, version, enabled, ...metadata },
        headers: caller.headers,
      });

    return OrgSkills.of({
      list: Effect.fn("OrgSkills.list")(function* (caller, orgId, filters) {
        yield* requireOrg(caller, orgId);
        const { kind, teamId, enabled, query } = filters;
        if (teamId !== undefined && !isUuid(teamId)) return [];
        const pattern = query === undefined ? undefined : likePattern(query);
        const rows = yield* db.run("admin-list-org-skills", (tx) =>
          tx
            .select()
            .from(orgSkills)
            .where(
              and(
                eq(orgSkills.orgId, orgId),
                kind && eq(orgSkills.kind, kind),
                teamId === undefined ? undefined : eq(orgSkills.teamId, teamId),
                enabled === undefined ? undefined : eq(orgSkills.enabled, enabled),
                pattern === undefined
                  ? undefined
                  : or(
                      ilike(orgSkills.name, pattern),
                      ilike(orgSkills.slug, pattern),
                      ilike(orgSkills.description, pattern),
                    ),
              ),
            )
            .orderBy(asc(orgSkills.slug)),
        );
        return rows.map(toAdminSkill);
      }),

      create: Effect.fn("OrgSkills.create")(function* (caller, orgId, input) {
        yield* requireOrg(caller, orgId);
        yield* refuseUnstorable(input);
        return yield* transaction("admin-create-org-skill", async (tx) => {
          const locked = await lockForChange(tx, caller, orgId, input.teamId);
          if (isRefusal(locked)) return locked;
          const taken = await refuseTakenSlug(tx, orgId, input.slug);
          if (taken) return taken;
          const { userId } = caller.principal;
          const [row] = await tx
            .insert(orgSkills)
            .values({
              ...toColumns(input),
              teamId: locked.teamId,
              orgId,
              createdByUserId: userId,
              updatedByUserId: userId,
            })
            .returning();
          await audit(tx, caller, "created", row!);
          return toAdminSkill(row!);
        });
      }),

      update: Effect.fn("OrgSkills.update")(function* (caller, target, input) {
        yield* requireOrg(caller, target.orgId);
        yield* refuseUnstorable(input);
        return yield* transaction("admin-update-org-skill", async (tx) => {
          const locked = await lockForChange(tx, caller, target.orgId, input.teamId);
          if (isRefusal(locked)) return locked;
          const row = await lockSkill(tx, target);
          if (!row) return notFound("Skill");
          const changes = Object.fromEntries(
            Object.entries({ ...toColumns(input), teamId: locked.teamId }).filter(
              ([column, value]) =>
                value !== undefined && !NodeUtil.isDeepStrictEqual(value, Reflect.get(row, column)),
            ),
          );
          const changed = Object.keys(changes);
          if (changed.length === 0) return toAdminSkill(row);
          const taken =
            input.slug !== undefined && input.slug !== row.slug
              ? await refuseTakenSlug(tx, row.orgId, input.slug)
              : undefined;
          if (taken) return taken;
          const [saved] = await tx
            .update(orgSkills)
            .set({
              ...changes,
              ...(changed.some((column) => !UNVERSIONED.has(column)) && {
                version: row.version + 1,
              }),
              updatedByUserId: caller.principal.userId,
              updatedAt: sql`now()`,
            })
            .where(eq(orgSkills.id, row.id))
            .returning();
          await audit(tx, caller, "updated", saved!, {
            changed: changed.map((column) =>
              column === "modelPolicyJson" ? "modelPolicy" : column,
            ),
          });
          return toAdminSkill(saved!);
        });
      }),

      delete: Effect.fn("OrgSkills.delete")(function* (caller, target) {
        yield* requireOrg(caller, target.orgId);
        yield* transaction("admin-delete-org-skill", async (tx) => {
          const locked = await lockForChange(tx, caller, target.orgId, null);
          if (isRefusal(locked)) return locked;
          const row = await lockSkill(tx, target);
          if (!row) return notFound("Skill");
          await tx.delete(orgSkills).where(eq(orgSkills.id, row.id));
          await audit(tx, caller, "deleted", row);
          return undefined;
        });
      }),

      listVisible: Effect.fn("OrgSkills.listVisible")(function* (principal, orgId) {
        const { org } = yield* access.requireOrg(principal, orgId, "read");
        const { userId, environment } = principal;
        const rows = yield* db.run("list-visible-org-skills", (tx) =>
          tx
            .select()
            .from(orgSkills)
            .where(
              and(
                eq(orgSkills.orgId, org.id),
                eq(orgSkills.enabled, true),
                or(
                  isNull(orgSkills.teamId),
                  inArray(
                    orgSkills.teamId,
                    tx
                      .select({ teamId: teamMembers.teamId })
                      .from(teamMembers)
                      .where(eq(teamMembers.userId, userId)),
                  ),
                  environment === null
                    ? undefined
                    : exists(
                        tx
                          .select({ id: environmentGrants.id })
                          .from(environmentGrants)
                          .innerJoin(
                            environmentLinks,
                            and(
                              eq(environmentLinks.orgId, environmentGrants.orgId),
                              eq(environmentLinks.environmentId, environmentGrants.environmentId),
                              eq(environmentLinks.ownerUserId, userId),
                              eq(environmentLinks.ownershipMode, "org"),
                              isNull(environmentLinks.revokedAt),
                            ),
                          )
                          .where(
                            and(
                              eq(environmentGrants.orgId, environment.orgId),
                              eq(environmentGrants.environmentId, environment.environmentId),
                              eq(environmentGrants.subjectType, "team"),
                              sql`${environmentGrants.subjectId} = ${orgSkills.teamId}::text`,
                              isHonoredGrant(tx),
                            ),
                          ),
                      ),
                ),
              ),
            )
            .orderBy(asc(orgSkills.slug)),
        );
        const skills = rows.map(toSkill);
        const hash = yield* digest
          .digest(Digest.sha256, new TextEncoder().encode(identityOf(skills)))
          .pipe(Effect.orDie);
        return { digest: Hex.encode(hash), skills };
      }),
    });
  }),
);
