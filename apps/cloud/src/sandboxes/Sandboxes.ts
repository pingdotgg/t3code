// oxlint-disable effecttsgo/node-builtin-import -- makes ids inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import type {
  CabriCodeAdminSandboxPage,
  CabriCodeAdminSandboxQuery,
} from "@t3tools/contracts/cabricodeAdmin";
import {
  CabriCodeAuthError,
  type CabriCodeConflictError,
  CabriCodeForbiddenError,
  type CabriCodeNotFoundError,
  type CabriCodeOrgId,
  type CabriCodeSandbox,
  CabriCodeSandboxCallbackInput,
  type CabriCodeSandboxLaunchInput,
  type CabriCodeSandboxTemplateSummary,
  type CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { sanitizeSharedText } from "@t3tools/shared/cabricodeSharedText";
import { and, desc, eq, getColumns, isNotNull, isNull, lte, or, type SQL, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  type AdminCaller,
  conflict,
  invalid,
  isRefusal,
  lockHolder,
  makeResolveScope,
  makeTransaction,
  managesOrg,
  notFound,
  within,
} from "../admin/guards.ts";
import { readProviderEnv } from "../auth/AccountProviderCredentials.ts";
import { type AuditHeaders, recordAudit } from "../auth/audit.ts";
import { findRefusingOrgs, orgPolicyError } from "../auth/orgAccessPolicy.ts";
import { highestOrgRole, isActiveUser } from "../auth/organizations.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import * as IssueAccess from "../issues/IssueAccess.ts";
import { placeOf } from "../outboundAddress.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import { decodeCursor, encodeCursor, InstantCursor } from "../persistence/paging.ts";
import { sandboxInstances, sandboxTemplates } from "../persistence/schema.ts";
import { isAllowedRepo, parseRepoUrl } from "./repositories.ts";
import {
  type CreateRequest,
  isSignedCallback,
  makeSandboxDrivers,
  type Provisioner,
  withoutAnswer,
} from "./SandboxDriver.ts";
import {
  isActiveSandbox,
  parseConfig,
  selectTemplates,
  toTemplateSummary,
} from "./SandboxTemplates.ts";

const DEFAULT_PAGE_SIZE = 50;
/** shortcut: a member sees this many of an org's sandboxes; page them once someone needs more. */
const MAX_LISTED = 100;
const MAX_ERROR_LENGTH = 500;
/** In one round, and how many of them at once. What is left waits for the next round. */
const MAX_REAPED = 200;
const REAPED_AT_ONCE = 10;
/** So that an org whose provisioner answers late, or never, holds up nobody else's. */
const MAX_REAPED_PER_ORG = 30;
const REAPED_AT_ONCE_PER_ORG = 2;
/** Longer than any request to a provisioner takes. After it, a stop that got no answer is retried. */
const STOP_LEASE = sql`interval '60 seconds'`;
/** For how long a stop is retried before the sandbox counts as failed. */
const STOP_PATIENCE = sql`interval '24 hours'`;

interface MemberCaller extends Pick<IssueAccess.Principal, "userId" | "signIn"> {
  readonly headers: AuditHeaders;
}
interface Target {
  readonly orgId: CabriCodeOrgId;
  readonly instanceId: string;
}

type ReadError = CabriCodeForbiddenError | CabriCodeNotFoundError | CloudDb.CloudDbError;
type WriteError = ReadError | CabriCodeConflictError;
type MemberError = IssueAccess.AccessError | CabriCodeConflictError;

/** Sandboxes from the request for one until the provisioner has taken it down. */
export class Sandboxes extends Context.Service<
  Sandboxes,
  {
    /** Those that are enabled. */
    readonly listTemplates: (
      caller: MemberCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<ReadonlyArray<CabriCodeSandboxTemplateSummary>, IssueAccess.AccessError>;
    readonly list: (
      caller: MemberCaller,
      orgId: CabriCodeOrgId,
      all: boolean,
    ) => Effect.Effect<ReadonlyArray<CabriCodeSandbox>, IssueAccess.AccessError>;
    /** Answers once the provisioner has. A refusal of its own makes a sandbox that failed. */
    readonly launch: (
      caller: MemberCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeSandboxLaunchInput,
    ) => Effect.Effect<CabriCodeSandbox, MemberError | CabriCodeValidationError>;
    readonly heartbeat: (
      caller: MemberCaller,
      target: Target,
    ) => Effect.Effect<CabriCodeSandbox, MemberError>;
    /** Still `stopping` when the provisioner did not confirm. `reapExpired` then tries again. */
    readonly stop: (
      caller: MemberCaller,
      target: Target,
    ) => Effect.Effect<CabriCodeSandbox, MemberError>;
    /** What a provisioner reports. Every signature that does not fit is refused the same way. */
    readonly receiveCallback: (
      instanceId: string,
      signed: Parameters<typeof isSignedCallback>[2],
    ) => Effect.Effect<
      void,
      CabriCodeAuthError | CabriCodeValidationError | CabriCodeConflictError | CloudDb.CloudDbError
    >;
    readonly adminList: (
      caller: AdminCaller,
      query: CabriCodeAdminSandboxQuery,
    ) => Effect.Effect<CabriCodeAdminSandboxPage, ReadError | CabriCodeValidationError>;
    /** Also works while the org is suspended. */
    readonly adminStop: (
      caller: AdminCaller,
      instanceId: string,
    ) => Effect.Effect<CabriCodeSandbox, WriteError>;
    /**
     * Stops what expired, or belongs to a suspended org or to someone who was banned or left, and
     * retries stops without an answer.
     */
    readonly reapExpired: Effect.Effect<void, CloudDb.CloudDbError>;
  }
>()("@cabricode/cloud/sandboxes/Sandboxes") {}

/** One round of the worker in `server.ts`, for tests to run when they want it. */
export const reapExpiredSandboxes = Effect.flatMap(Sandboxes, ({ reapExpired }) => reapExpired);

type Row = typeof sandboxInstances.$inferSelect;

const selectSandboxes = (tx: CloudDb.CloudDatabase, match: SQL | undefined) =>
  tx
    .select({
      ...getColumns(sandboxInstances),
      templateName: sandboxTemplates.name,
      requestedByName: user.name,
      requestedByEmail: user.email,
    })
    .from(sandboxInstances)
    .innerJoin(user, eq(user.id, sandboxInstances.requestedByUserId))
    .leftJoin(sandboxTemplates, eq(sandboxTemplates.id, sandboxInstances.templateId))
    .where(match);

const toSandbox = (
  row: Awaited<ReturnType<typeof selectSandboxes>>[number],
  forAdmin: boolean,
): CabriCodeSandbox => ({
  id: row.id,
  orgId: row.orgId as CabriCodeOrgId,
  templateId: row.templateId,
  templateName: row.templateName,
  requestedByUserId: row.requestedByUserId,
  requestedByName: row.requestedByName,
  requestedByEmail: row.requestedByEmail,
  label: row.label,
  repoUrl: row.repoUrl,
  branch: row.branch,
  environmentId: row.environmentId,
  externalId: row.externalId,
  status: row.status,
  idleExpiresAt: row.idleExpiresAt.toISOString(),
  maxExpiresAt: row.maxExpiresAt.toISOString(),
  lastActivityAt: row.lastActivityAt.toISOString(),
  // What the provisioner answered is for administrators alone.
  errorMessage:
    forAdmin || row.errorMessage === null ? row.errorMessage : withoutAnswer(row.errorMessage),
  stoppedAt: row.stoppedAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

/** Cut last, so that no secret is cut into something the patterns miss. */
const cleanError = (text: string) =>
  sanitizeSharedText(text).slice(0, MAX_ERROR_LENGTH).toWellFormed().trim() ||
  "The provisioner gave no reason.";

const isStoppable = ({ status }: Pick<Row, "status">) =>
  status === "provisioning" || status === "running";
const hasEnded = ({ status }: Pick<Row, "status">) => status === "stopped" || status === "failed";
const ended = () => conflict("The sandbox has ended.");

const inMinutes = (minutes: number) => sql`make_interval(mins => ${minutes}::int)`;
/** The idle timeout from now on, which never outlasts the sandbox. */
const activeNow = (idleTimeoutMinutes: number) => ({
  lastActivityAt: sql`now()`,
  idleExpiresAt: sql`least(${sandboxInstances.maxExpiresAt}, now() + ${inMinutes(idleTimeoutMinutes)})`,
});

const setSandbox = async (
  tx: CloudDb.CloudDatabase,
  id: string,
  values: Parameters<ReturnType<typeof tx.update<typeof sandboxInstances>>["set"]>[0],
) => {
  const [row] = await tx
    .update(sandboxInstances)
    .set({ updatedAt: sql`now()`, ...values })
    .where(eq(sandboxInstances.id, id))
    .returning();
  return row!;
};

const lockSandbox = async (tx: CloudDb.CloudDatabase, id: string) => {
  const [row] = await tx
    .select()
    .from(sandboxInstances)
    .where(eq(sandboxInstances.id, id))
    .for("update");
  return row;
};

/** Who did it: nobody in person when the provisioner or the clock did. */
interface By {
  readonly userId: string | null;
  readonly headers: AuditHeaders;
}
const NOBODY: By = { userId: null, headers: null };

const audit = (
  tx: CloudDb.CloudDatabase,
  action: "launched" | "failed" | "stopped" | "reaped",
  row: Row,
  { userId, headers }: By,
  metadata: Readonly<Record<string, unknown>> = {},
) =>
  recordAudit(tx, {
    action: `sandbox.${action}`,
    orgId: row.orgId,
    actorUserId: userId,
    targetType: "sandbox",
    targetId: row.id,
    metadata: {
      label: row.label,
      templateId: row.templateId,
      requestedByUserId: row.requestedByUserId,
      ...metadata,
    },
    headers,
  });

const fail = async (tx: CloudDb.CloudDatabase, row: Row, by: By, error: string) => {
  const errorMessage = cleanError(error);
  const failed = await setSandbox(tx, row.id, {
    status: "failed",
    errorMessage,
    stoppedAt: sql`now()`,
  });
  await audit(tx, "failed", failed, by, { error: errorMessage });
  return failed;
};

/** Decides that it stops, which is what the log records. The provisioner is told afterwards. */
const beginStop = async (
  tx: CloudDb.CloudDatabase,
  row: Row,
  action: "stopped" | "reaped",
  by: By,
  reason: string,
) => {
  const stopping = await setSandbox(tx, row.id, {
    status: "stopping",
    lastActivityAt: sql`now()`,
    errorMessage: null,
  });
  await audit(tx, action, stopping, by, { reason });
  return { row: stopping, reason };
};
type Stopping = Awaited<ReturnType<typeof beginStop>>;

/**
 * The org and then the caller's membership and account, which stay as they are until the
 * transaction ends. With `alone`, nobody else launches in the org meanwhile.
 */
const lockMembership = async (
  tx: CloudDb.CloudDatabase,
  { userId, signIn }: MemberCaller,
  orgId: string,
  alone = false,
) => {
  const [org] = await tx
    .select({ slug: organization.slug, suspendedAt: organization.suspendedAt })
    .from(organization)
    .where(eq(organization.id, orgId))
    // Not `update`, which would also wait for every row that names the org.
    .for(alone ? "no key update" : "share");
  const [held] = await tx
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
    .for("share");
  const [account] = await tx
    .select({ id: user.id })
    .from(user)
    .where(and(eq(user.id, userId), isActiveUser))
    .for("share");
  const role = held && highestOrgRole(held.role);
  if (!org || !role || !account) return notFound("Organization");
  if (org.suspendedAt !== null) return conflict("The organization is suspended.");
  const [refusing] = await findRefusingOrgs(tx, userId, signIn, eq(organization.id, orgId));
  if (refusing) return orgPolicyError(refusing.code);
  return { orgSlug: org.slug, role };
};

const isAdminRole = (role: string) => role === "owner" || role === "admin";

const decodeCallback = Schema.decodeUnknownOption(
  Schema.fromJsonString(CabriCodeSandboxCallbackInput),
);
const encodeInstantCursor = encodeCursor(InstantCursor);

export const layer = Layer.effect(
  Sandboxes,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const access = yield* IssueAccess.IssueAccess;
    const cloudConfig = yield* CloudConfig.CloudConfig;
    const { publicOrigin } = cloudConfig;
    const transaction = makeTransaction(db);
    const resolveScope = makeResolveScope(db);
    const drivers = makeSandboxDrivers(cloudConfig, {
      loopback: placeOf(new URL(publicOrigin)) === "loopback",
    });

    const load = Effect.fnUntraced(function* (id: string, forAdmin = false) {
      const [row] = yield* db.run("find-sandbox", (tx) =>
        selectSandboxes(tx, eq(sandboxInstances.id, id)),
      );
      return row ? toSandbox(row, forAdmin) : yield* notFound("Sandbox");
    });

    const requireMember = ({ userId, signIn }: MemberCaller, orgId: string) =>
      access.requireOrg({ userId, environment: null, viaApiKey: false, signIn }, orgId, "read");

    const askToStop = Effect.fnUntraced(function* ({ row, reason }: Stopping) {
      const [template] = yield* db.run("find-sandbox-template", (tx) =>
        tx
          .select()
          .from(sandboxTemplates)
          .where(eq(sandboxTemplates.id, row.templateId ?? "")),
      );
      if (!template) return "The template of this sandbox is gone.";
      const { id: instanceId, externalId, orgId } = row;
      const error = yield* drivers[template.driver].stop(template, {
        instanceId,
        externalId,
        orgId,
        reason,
      });
      return error !== null && row.credentialsInjected ? withoutAnswer(error) : error;
    });

    /** Outside of any transaction: a slow provisioner must not hold a lock. */
    const finishStop = Effect.fnUntraced(function* (stopping: Stopping) {
      const error = yield* askToStop(stopping);
      yield* db.transaction("settle-sandbox-stop", async (tx) => {
        const row = await lockSandbox(tx, stopping.row.id);
        // The provisioner may have reported the end itself meanwhile.
        if (row?.status !== "stopping") return;
        await setSandbox(
          tx,
          row.id,
          error === null
            ? { status: "stopped", stoppedAt: sql`now()`, errorMessage: null }
            : { errorMessage: cleanError(error) },
        );
      });
    });

    /** Uninterruptible, or a client that hangs up would leave a request without its outcome. */
    const provision = Effect.fnUntraced(function* (launched: {
      readonly row: Row;
      readonly template: Provisioner & { readonly configJson: string };
      readonly orgSlug: string;
      readonly by: By;
      readonly providerEnv: CreateRequest["providerEnv"];
    }) {
      const { row, template, orgSlug, by, providerEnv } = launched;
      const config = parseConfig(template.configJson);
      const outcome = yield* drivers[template.driver].create(template, {
        instanceId: row.id,
        orgId: row.orgId,
        orgSlug,
        requestedByUserId: row.requestedByUserId,
        label: row.label,
        repoUrl: row.repoUrl,
        branch: row.branch,
        config,
        callbackUrl: `${publicOrigin}/v1/sandboxes/${row.id}/callback`,
        ...(providerEnv && { providerEnv }),
      });
      const settled = yield* db.transaction("settle-sandbox-launch", async (tx) => {
        const current = await lockSandbox(tx, row.id);
        if (!current) return undefined;
        if ("error" in outcome) {
          // It may have been stopped, or have reported that it runs, before the request ended.
          if (current.status !== "provisioning") return current;
          if (!outcome.mayRun) return fail(tx, current, by, outcome.error);
          const errorMessage = cleanError(outcome.error);
          await audit(tx, "failed", current, by, { error: errorMessage });
          // It still takes up a place until the provisioner confirms that there is nothing.
          return setSandbox(tx, row.id, {
            status: "stopping",
            lastActivityAt: sql`now()`,
            errorMessage,
          });
        }
        const { externalId, environmentId, status } = outcome.created;
        return setSandbox(tx, row.id, {
          externalId,
          environmentId: environmentId ?? current.environmentId,
          ...(current.status === "provisioning" &&
            status === "running" && {
              status,
              ...activeNow(config.idleTimeoutMinutes),
            }),
        });
      });
      if (!settled || isStoppable(settled) || ("error" in outcome && !outcome.mayRun)) return;
      // It exists, or may, and is not wanted any more. An earlier stop came too early for it.
      const unconfirmed = yield* askToStop({ row: settled, reason: "launch_abandoned" });
      yield* db.transaction("settle-abandoned-sandbox", async (tx) => {
        const current = await lockSandbox(tx, row.id);
        if (!current) return;
        if (unconfirmed === null) {
          if (current.status === "stopping" && "error" in outcome) {
            await setSandbox(tx, row.id, { status: "failed", stoppedAt: sql`now()` });
          }
        } else if (hasEnded(current)) {
          // `reapExpired` asks again.
          await setSandbox(tx, row.id, {
            status: "stopping",
            lastActivityAt: sql`now()`,
            stoppedAt: null,
            errorMessage: cleanError(unconfirmed),
          });
        }
      });
    }, Effect.uninterruptible);

    /** The caller's own sandbox, or any of the org's for whoever manages it. */
    const lockOwn = async (tx: CloudDb.CloudDatabase, caller: MemberCaller, target: Target) => {
      const held = await lockMembership(tx, caller, target.orgId);
      if (isRefusal(held)) return held;
      const row = await lockSandbox(tx, target.instanceId);
      if (row?.orgId !== target.orgId) return notFound("Sandbox");
      return { row, role: held.role, own: row.requestedByUserId === caller.userId };
    };

    const stopNow = Effect.fnUntraced(function* (
      outcome: Stopping | undefined,
      instanceId: string,
      forAdmin = false,
    ) {
      // Somebody else's stop is under way already.
      if (outcome) yield* finishStop(outcome);
      return yield* load(instanceId, forAdmin);
    }, Effect.uninterruptible);

    /** The org of a sandbox, whoever launched it, and what they are in that org. */
    const joinHolders = [
      eq(organization.id, sandboxInstances.orgId),
      eq(user.id, sandboxInstances.requestedByUserId),
      and(eq(member.organizationId, sandboxInstances.orgId), eq(member.userId, user.id)),
    ] as const;
    /** A ban without an end makes `isActiveUser` null rather than false. */
    const isShutOut = sql`${isActiveUser} is not true`;
    /** Why an active sandbox ends without anyone asking. */
    const reapReason = sql<string | null>`case
      when ${organization.suspendedAt} is not null then 'org_suspended'
      when ${isShutOut} then 'requester_banned'
      when ${isNull(member.id)} then 'requester_removed'
      when ${sandboxInstances.maxExpiresAt} <= now() then 'max_lifetime'
      when ${sandboxInstances.idleExpiresAt} <= now() then 'idle'
    end`;
    const isDue = and(
      isActiveSandbox,
      or(
        and(
          eq(sandboxInstances.status, "stopping"),
          lte(sandboxInstances.updatedAt, sql`now() - ${STOP_LEASE}`),
        ),
        and(
          sql`${sandboxInstances.status} <> 'stopping'`,
          or(
            lte(sandboxInstances.idleExpiresAt, sql`now()`),
            lte(sandboxInstances.maxExpiresAt, sql`now()`),
            isNotNull(organization.suspendedAt),
            isShutOut,
            isNull(member.id),
          ),
        ),
      ),
    );

    const reap = Effect.fnUntraced(function* (id: string) {
      const stopping = yield* db.transaction(
        "reap-sandbox",
        async (tx): Promise<Stopping | undefined> => {
          const [due] = await tx
            .select({
              row: getColumns(sandboxInstances),
              reason: reapReason,
              outOfPatience: sql<boolean>`${sandboxInstances.lastActivityAt} <= now() - ${STOP_PATIENCE}`,
            })
            .from(sandboxInstances)
            .innerJoin(organization, joinHolders[0])
            .innerJoin(user, joinHolders[1])
            .leftJoin(member, joinHolders[2])
            .where(and(eq(sandboxInstances.id, id), isDue))
            .for("update", { of: sandboxInstances, skipLocked: true });
          if (!due) return undefined;
          const { row, reason, outOfPatience } = due;
          if (row.status !== "stopping") {
            return beginStop(tx, row, "reaped", NOBODY, reason ?? "idle");
          }
          if (outOfPatience) {
            const error = `The provisioner never confirmed that it stopped. ${row.errorMessage ?? ""}`;
            await fail(tx, row, NOBODY, error);
            return undefined;
          }
          return { row: await setSandbox(tx, id, {}), reason: "retry" };
        },
      );
      if (stopping) yield* finishStop(stopping);
    });

    return Sandboxes.of({
      listTemplates: Effect.fn("Sandboxes.listTemplates")(function* (caller, orgId) {
        yield* requireMember(caller, orgId);
        const rows = yield* db.run("list-sandbox-templates", (tx) => selectTemplates(tx, orgId));
        return rows.filter(({ enabled }) => enabled).map(toTemplateSummary);
      }),

      list: Effect.fn("Sandboxes.list")(function* (caller, orgId, all) {
        const { org } = yield* requireMember(caller, orgId);
        if (all && !isAdminRole(org.role)) {
          return yield* new CabriCodeForbiddenError({
            detail: "Only the organization's owners and admins see everyone's sandboxes.",
          });
        }
        const rows = yield* db.run("list-sandboxes", (tx) =>
          selectSandboxes(
            tx,
            and(
              eq(sandboxInstances.orgId, orgId),
              all ? undefined : eq(sandboxInstances.requestedByUserId, caller.userId),
            ),
          )
            .orderBy(sql`${isActiveSandbox} desc`, desc(sandboxInstances.createdAt))
            .limit(MAX_LISTED),
        );
        return rows.map((row) => toSandbox(row, isAdminRole(org.role)));
      }),

      launch: Effect.fn("Sandboxes.launch")(function* (caller, orgId, input) {
        const repoUrl = input.repoUrl === undefined ? null : parseRepoUrl(input.repoUrl);
        if (repoUrl === undefined) {
          return yield* invalid(
            "The repository has to be a complete https:// address without a password.",
          );
        }
        const launch = transaction("launch-sandbox", async (tx) => {
          // Alone in the org from here on, so that no two launches count the same free place.
          const held = await lockMembership(tx, caller, orgId, true);
          if (isRefusal(held)) return held;
          if (!IssueAccess.canWrite(held.role)) {
            return new CabriCodeForbiddenError({ detail: "Viewers cannot launch sandboxes." });
          }
          const [template] = await tx
            .select()
            .from(sandboxTemplates)
            .where(
              and(eq(sandboxTemplates.id, input.templateId), eq(sandboxTemplates.orgId, orgId)),
            )
            .for("share");
          if (!template?.enabled) return notFound("Sandbox template");
          const config = parseConfig(template.configJson);
          if (repoUrl !== null && !isAllowedRepo(repoUrl, config)) {
            return invalid("This template does not allow that repository.");
          }
          const [active] = await tx
            .select({
              inOrg: sql<number>`count(*)::int`,
              own: sql<number>`(count(*) filter (where ${eq(sandboxInstances.requestedByUserId, caller.userId)}))::int`,
            })
            .from(sandboxInstances)
            .where(and(eq(sandboxInstances.orgId, orgId), isActiveSandbox));
          if (active!.own >= template.maxConcurrentPerUser) {
            return conflict(
              `You have ${active!.own} active sandboxes, and this template allows ${template.maxConcurrentPerUser}. Stop one first.`,
            );
          }
          if (active!.inOrg >= template.maxConcurrentPerOrg) {
            return conflict(
              `The organization has ${active!.inOrg} active sandboxes, and this template allows ${template.maxConcurrentPerOrg}.`,
            );
          }
          const providerEnv =
            config.injectRequesterCredentials === false
              ? undefined
              : await readProviderEnv(tx, cloudConfig, caller.userId);
          if (isRefusal(providerEnv)) return providerEnv;
          const lifetime = inMinutes(config.maxLifetimeMinutes);
          const [row] = await tx
            .insert(sandboxInstances)
            .values({
              id: NodeCrypto.randomUUID(),
              templateId: template.id,
              orgId,
              requestedByUserId: caller.userId,
              label: input.label,
              repoUrl,
              branch: input.branch ?? null,
              status: "provisioning",
              credentialsInjected: providerEnv !== undefined,
              idleExpiresAt: sql`now() + least(${lifetime}, ${inMinutes(config.idleTimeoutMinutes)})`,
              maxExpiresAt: sql`now() + ${lifetime}`,
              lastActivityAt: sql`now()`,
            })
            .returning();
          await audit(tx, "launched", row!, caller, { repoUrl, branch: row!.branch });
          return { row: row!, template, orgSlug: held.orgSlug, by: caller, providerEnv };
        });
        const launched = yield* launch.pipe(Effect.tap(provision), Effect.uninterruptible);
        return yield* load(launched.row.id);
      }),

      heartbeat: Effect.fn("Sandboxes.heartbeat")(function* (caller, target) {
        yield* transaction("extend-sandbox", async (tx) => {
          const found = await lockOwn(tx, caller, target);
          if (isRefusal(found)) return found;
          const { row, own } = found;
          if (!own) {
            return new CabriCodeForbiddenError({
              detail: "Only whoever launched the sandbox can keep it running.",
            });
          }
          if (!isStoppable(row)) return ended();
          const [template] = await tx
            .select({ configJson: sandboxTemplates.configJson })
            .from(sandboxTemplates)
            .where(eq(sandboxTemplates.id, row.templateId ?? ""));
          if (!template) return ended();
          await setSandbox(
            tx,
            row.id,
            activeNow(parseConfig(template.configJson).idleTimeoutMinutes),
          );
          return undefined;
        });
        return yield* load(target.instanceId);
      }),

      stop: Effect.fn("Sandboxes.stop")(function* (caller, target) {
        const begin = transaction("stop-sandbox", async (tx) => {
          const found = await lockOwn(tx, caller, target);
          if (isRefusal(found)) return found;
          const { row, own, role } = found;
          if (!own && !isAdminRole(role)) {
            return new CabriCodeForbiddenError({
              detail: "Only whoever launched the sandbox, or an administrator, can stop it.",
            });
          }
          if (hasEnded(row)) return ended();
          return isStoppable(row)
            ? beginStop(tx, row, "stopped", caller, own ? "user_requested" : "admin_requested")
            : undefined;
        });
        return yield* begin.pipe(
          Effect.flatMap((stopping) => stopNow(stopping, target.instanceId)),
          Effect.uninterruptible,
        );
      }),

      receiveCallback: Effect.fn("Sandboxes.receiveCallback")(function* (instanceId, signed) {
        const [found] = yield* db.run("find-sandbox-provisioner", (tx) =>
          tx
            .select({ template: getColumns(sandboxTemplates) })
            .from(sandboxInstances)
            .innerJoin(sandboxTemplates, eq(sandboxTemplates.id, sandboxInstances.templateId))
            .where(eq(sandboxInstances.id, instanceId)),
        );
        if (!found || !(yield* isSignedCallback(cloudConfig, found.template, signed))) {
          return yield* new CabriCodeAuthError({
            detail: "The callback's signature or timestamp is not valid.",
          });
        }
        const decoded = decodeCallback(signed.body);
        if (Option.isNone(decoded)) {
          return yield* invalid("The callback's body is not the JSON it has to be.");
        }
        const report = decoded.value;
        // Every sandbox of a template shares one secret.
        if (report.instanceId !== instanceId) {
          return yield* invalid("The callback is about another sandbox.");
        }
        yield* transaction("receive-sandbox-callback", async (tx) => {
          const row = await lockSandbox(tx, instanceId);
          if (!row) return ended();
          // The same report again, whose answer the provisioner may have missed.
          if (row.status === report.status && hasEnded(row)) return undefined;
          if (hasEnded(row)) return ended();
          const named = {
            externalId: report.externalId ?? row.externalId,
            environmentId: report.environmentId ?? row.environmentId,
          };
          if (report.status === "failed") {
            await setSandbox(tx, row.id, named);
            await fail(
              tx,
              row,
              NOBODY,
              // It may quote a key in any form, which no pattern finds for sure.
              row.credentialsInjected
                ? "The provisioner reported a failure. See its log."
                : (report.errorMessage ?? ""),
            );
            return undefined;
          }
          if (report.status === "stopped") {
            const stopped = await setSandbox(tx, row.id, {
              ...named,
              status: "stopped",
              stoppedAt: sql`now()`,
              errorMessage: null,
            });
            // One that was stopping is in the log already.
            if (isStoppable(row)) {
              await audit(tx, "stopped", stopped, NOBODY, { reason: "provisioner_reported" });
            }
            return undefined;
          }
          const { idleTimeoutMinutes } = parseConfig(found.template.configJson);
          await setSandbox(tx, row.id, {
            ...named,
            ...(row.status === "provisioning" && {
              status: "running",
              ...activeNow(idleTimeoutMinutes),
            }),
          });
          return undefined;
        });
      }),

      adminList: Effect.fn("Sandboxes.adminList")(function* (
        caller,
        { orgId, status, cursor, limit = DEFAULT_PAGE_SIZE },
      ) {
        const scope = yield* resolveScope(caller, orgId);
        const after = cursor === undefined ? undefined : yield* decodeCursor(InstantCursor, cursor);
        const { createdAt, id } = sandboxInstances;
        const rows = yield* db.run("admin-list-sandboxes", (tx) =>
          selectSandboxes(
            tx,
            and(
              within(sandboxInstances.orgId, scope),
              status === "active" ? isActiveSandbox : status && eq(sandboxInstances.status, status),
              after && sql`(${createdAt}, ${id}) < (${after.at}::timestamptz, ${after.id})`,
            ),
          )
            .orderBy(desc(createdAt), desc(id))
            .limit(limit + 1),
        );
        const items = rows.slice(0, limit).map((row) => toSandbox(row, true));
        const last = items.at(-1);
        return {
          items,
          nextCursor:
            rows.length > limit && last
              ? encodeInstantCursor({ v: 1, at: last.createdAt, id: last.id })
              : null,
        };
      }),

      adminStop: Effect.fn("Sandboxes.adminStop")(function* (caller, instanceId) {
        const begin = transaction("admin-stop-sandbox", async (tx) => {
          const [found] = await tx
            .select({ orgId: sandboxInstances.orgId })
            .from(sandboxInstances)
            .where(eq(sandboxInstances.id, instanceId));
          if (!found || !managesOrg(found.orgId)(caller.principal)) return notFound("Sandbox");
          const current = await lockHolder(tx, caller, found.orgId);
          if (isRefusal(current)) return current;
          const row = await lockSandbox(tx, instanceId);
          if (!row) return notFound("Sandbox");
          if (hasEnded(row)) return ended();
          const by = { userId: caller.principal.userId, headers: caller.headers };
          return isStoppable(row)
            ? beginStop(tx, row, "stopped", by, "admin_requested")
            : undefined;
        });
        return yield* begin.pipe(
          Effect.flatMap((stopping) => stopNow(stopping, instanceId, true)),
          Effect.uninterruptible,
        );
      }),

      reapExpired: Effect.gen(function* () {
        const due = yield* db.run("find-expired-sandboxes", (tx) => {
          const ranked = tx
            .select({
              id: sandboxInstances.id,
              orgId: sandboxInstances.orgId,
              updatedAt: sandboxInstances.updatedAt,
              place:
                sql<number>`row_number() over (partition by ${sandboxInstances.orgId} order by ${sandboxInstances.updatedAt})`.as(
                  "place",
                ),
            })
            .from(sandboxInstances)
            .innerJoin(organization, joinHolders[0])
            .innerJoin(user, joinHolders[1])
            .leftJoin(member, joinHolders[2])
            .where(isDue)
            .as("ranked");
          return tx
            .select({ id: ranked.id, orgId: ranked.orgId })
            .from(ranked)
            .where(lte(ranked.place, MAX_REAPED_PER_ORG))
            .orderBy(ranked.place, ranked.updatedAt)
            .limit(MAX_REAPED);
        });
        const free = Semaphore.makeUnsafe(REAPED_AT_ONCE);
        const freeIn = new Map(
          due.map(({ orgId }) => [orgId, Semaphore.makeUnsafe(REAPED_AT_ONCE_PER_ORG)] as const),
        );
        yield* Effect.forEach(
          due,
          ({ id, orgId }) =>
            reap(id).pipe(
              // One that fails must not keep the others running.
              Effect.catchCause((cause) =>
                Effect.logWarning("Reaping a sandbox failed", cause).pipe(
                  Effect.annotateLogs({ sandboxId: id }),
                ),
              ),
              free.withPermit,
              // The org's own first, or its queue would hold the places of everyone.
              freeIn.get(orgId)!.withPermit,
            ),
          { concurrency: "unbounded", discard: true },
        );
      }).pipe(Effect.withSpan("Sandboxes.reapExpired")),
    });
  }),
);
