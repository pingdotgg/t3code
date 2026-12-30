// oxlint-disable effecttsgo/node-builtin-import -- makes and compares link secrets around database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import {
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  type CabriCodeOrgId,
  type CabriCodeRateLimitError,
  type CabriCodeSharedThreadContent,
  type CabriCodeSharedThreadCreateInput,
  type CabriCodeSharedThreadCreateResult,
  type CabriCodeSharedThreadDetail,
  type CabriCodeSharedThreadListPage,
  type CabriCodeSharedThreadListQuery,
  type CabriCodeSharedThreadSummary,
  CabriCodeValidationError,
  SHARED_THREAD_MAX_BYTES,
  SHARED_THREAD_TITLE_MAX_LENGTH,
} from "@t3tools/contracts/cabricodeCloud";
import { sanitizeSharedText } from "@t3tools/shared/cabricodeSharedText";
import {
  and,
  count,
  desc,
  eq,
  getColumns,
  gt,
  isNotNull,
  isNull,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { type AuditHeaders, recordAudit } from "../auth/audit.ts";
import * as IdentityProvider from "../auth/IdentityProvider.ts";
import { loadOrgSettings } from "../auth/orgSettings.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import * as IssueAccess from "../issues/IssueAccess.ts";
import { member, user } from "../persistence/auth-schema.ts";
import { decodeCursor, encodeCursor, InstantCursor, Uuid } from "../persistence/paging.ts";
import { sharedThreadSnapshots } from "../persistence/schema.ts";
import { enforceRateLimit } from "../rateLimits.ts";

const LINK_TOKEN_PREFIX = "cabshare_";
const MAX_ACTIVE_PER_CREATOR = 200;
const DEFAULT_PAGE_SIZE = 50;

type OrgError = IssueAccess.AccessError;

/** Copies of conversations that people chose to publish, to their org or to whoever has the link. */
export class SharedThreads extends Context.Service<
  SharedThreads,
  {
    readonly create: (
      caller: IssueAccess.Principal,
      orgId: CabriCodeOrgId,
      input: CabriCodeSharedThreadCreateInput,
      headers: AuditHeaders,
    ) => Effect.Effect<
      CabriCodeSharedThreadCreateResult,
      OrgError | CabriCodeValidationError | CabriCodeRateLimitError
    >;
    readonly list: (
      caller: IssueAccess.Principal,
      orgId: CabriCodeOrgId,
      query: CabriCodeSharedThreadListQuery,
    ) => Effect.Effect<CabriCodeSharedThreadListPage, OrgError | CabriCodeValidationError>;
    /** For whoever published it, and those who manage the org. */
    readonly revoke: (
      caller: IssueAccess.Principal,
      input: { readonly orgId: CabriCodeOrgId; readonly snapshotId: string },
      headers: AuditHeaders,
    ) => Effect.Effect<void, OrgError>;
    /** `authorization` is the request's header. Every refusal is the same. */
    readonly read: (
      snapshotId: string,
      authorization: string | undefined,
    ) => Effect.Effect<CabriCodeSharedThreadDetail, CabriCodeNotFoundError | CloudDb.CloudDbError>;
    /** Deletes the content of those that expired. */
    readonly pruneExpired: Effect.Effect<void, CloudDb.CloudDbError>;
  }
>()("@cabricode/cloud/sharing/SharedThreads") {}

export const notFound = () =>
  new CabriCodeNotFoundError({ detail: "Shared conversation not found." });
const isUuid = Schema.is(Uuid);
const encodeInstantCursor = encodeCursor(InstantCursor);

// Without the content, which only `read` may load.
const { snapshot: _content, ...metadataColumns } = getColumns(sharedThreadSnapshots);

const isActive = and(
  isNull(sharedThreadSnapshots.revokedAt),
  isNotNull(sharedThreadSnapshots.snapshot),
  or(isNull(sharedThreadSnapshots.expiresAt), gt(sharedThreadSnapshots.expiresAt, sql`now()`)),
);

const selectMetadata = (db: CloudDb.CloudDatabase, match: SQL | undefined) =>
  db
    .select({ ...metadataColumns, createdByName: user.name })
    .from(sharedThreadSnapshots)
    .leftJoin(user, eq(user.id, sharedThreadSnapshots.createdByUserId))
    .where(match);
type Metadata = Awaited<ReturnType<typeof selectMetadata>>[number];

const toSummary = (row: Metadata): CabriCodeSharedThreadSummary => ({
  id: row.id,
  orgId: row.orgId as CabriCodeOrgId,
  environmentId: row.environmentId,
  threadId: row.threadId,
  title: row.title,
  projectTitle: row.projectTitle,
  visibility: row.visibility,
  createdByUserId: row.createdByUserId,
  createdByName: row.createdByName,
  createdAt: row.createdAt.toISOString(),
  expiresAt: row.expiresAt?.toISOString() ?? null,
  revokedAt: row.revokedAt?.toISOString() ?? null,
});

const hasRoom = async (db: CloudDb.CloudDatabase, userId: string) => {
  const [active] = await db
    .select({ total: count() })
    .from(sharedThreadSnapshots)
    .where(and(eq(sharedThreadSnapshots.createdByUserId, userId), isActive));
  return active!.total < MAX_ACTIVE_PER_CREATOR;
};

/** The active ones that match, newest first. */
export const listActive = Effect.fn("SharedThreads.listActive")(function* (
  db: CloudDb.CloudDb["Service"],
  match: SQL | undefined,
  { cursor, limit = DEFAULT_PAGE_SIZE }: CabriCodeSharedThreadListQuery,
) {
  const after = cursor === undefined ? undefined : yield* decodeCursor(InstantCursor, cursor);
  const { createdAt, id } = sharedThreadSnapshots;
  const rows = yield* db.run("list-shared-threads", (tx) =>
    selectMetadata(
      tx,
      and(
        match,
        isActive,
        after && sql`(${createdAt}, ${id}) < (${after.at}::timestamptz, ${after.id}::uuid)`,
      ),
    )
      .orderBy(desc(createdAt), desc(id))
      .limit(limit + 1),
  );
  const items = rows.slice(0, limit).map(toSummary);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      rows.length > limit && last
        ? encodeInstantCursor({ v: 1, at: last.createdAt, id: last.id })
        : null,
  };
});

const selectUnrevoked = (tx: CloudDb.CloudDatabase, snapshotId: string) =>
  tx
    .select(metadataColumns)
    .from(sharedThreadSnapshots)
    .where(and(eq(sharedThreadSnapshots.id, snapshotId), isNull(sharedThreadSnapshots.revokedAt)));

export const findUnrevoked = async (tx: CloudDb.CloudDatabase, snapshotId: string) =>
  isUuid(snapshotId) ? (await selectUnrevoked(tx, snapshotId))[0] : undefined;

/** The snapshot to revoke, locked until the transaction ends. */
export const lockUnrevoked = async (tx: CloudDb.CloudDatabase, snapshotId: string) =>
  isUuid(snapshotId) ? (await selectUnrevoked(tx, snapshotId).for("update"))[0] : undefined;

/** Deletes the content and keeps the row, which says who had published what. */
export const revokeLocked = async (
  tx: CloudDb.CloudDatabase,
  row: Pick<Metadata, "id" | "orgId" | "visibility">,
  by: { readonly userId: string; readonly headers: AuditHeaders },
) => {
  await tx
    .update(sharedThreadSnapshots)
    .set({ revokedAt: sql`now()`, snapshot: null })
    .where(eq(sharedThreadSnapshots.id, row.id));
  await recordAudit(tx, {
    action: "shared_thread.revoked",
    orgId: row.orgId,
    actorUserId: by.userId,
    targetType: "shared_thread",
    targetId: row.id,
    metadata: { visibility: row.visibility },
    headers: by.headers,
  });
};

/** Someone's public links, which end with their account. What they shared with an org stays. */
export const revokeLinksOf = async (tx: CloudDb.CloudDatabase, userId: string) => {
  await tx
    .update(sharedThreadSnapshots)
    .set({ revokedAt: sql`now()`, snapshot: null })
    .where(
      and(
        eq(sharedThreadSnapshots.createdByUserId, userId),
        eq(sharedThreadSnapshots.visibility, "link"),
        isNull(sharedThreadSnapshots.revokedAt),
      ),
    );
};

/** Cut last, so that no secret is cut into something the patterns miss. */
const cleanLine = (text: string | null) =>
  sanitizeSharedText(text ?? "")
    .trim()
    .slice(0, SHARED_THREAD_TITLE_MAX_LENGTH)
    .toWellFormed()
    .trim() || null;

/** Clients clean what they send. This is for the ones that do not. */
const cleanContent = (content: CabriCodeSharedThreadContent): CabriCodeSharedThreadContent => ({
  version: 1,
  repository: cleanLine(content.repository),
  branch: cleanLine(content.branch),
  items: content.items.map(({ kind, text }) => ({ kind, text: sanitizeSharedText(text) })),
});

const byteLengthOf = (content: CabriCodeSharedThreadContent) =>
  Buffer.byteLength(JSON.stringify(content));
const hashToken = (token: string) => NodeCrypto.createHash("sha256").update(token).digest();

export const layer = Layer.effect(
  SharedThreads,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const access = yield* IssueAccess.IssueAccess;
    const identity = yield* IdentityProvider.IdentityProvider;
    const { webOrigins, publicOrigin } = yield* CloudConfig.CloudConfig;
    const readerBase = `${webOrigins[0] ?? publicOrigin}/shared`;

    const noRoom = () =>
      new CabriCodeValidationError({
        detail: `You can share ${MAX_ACTIVE_PER_CREATOR} conversations at a time. Revoke one first.`,
      });

    /** Whether the header opens it: a member's session, or the secret of a link still vouched for. */
    const opens = Effect.fnUntraced(function* (row: Metadata, authorization: string | undefined) {
      const credential = /^Bearer +(\S+)$/i.exec(authorization ?? "")?.[1];
      if (credential === undefined) return false;
      const isLinkToken = credential.startsWith(LINK_TOKEN_PREFIX);
      if (row.visibility === "org") {
        if (isLinkToken) return false;
        const reader = Option.getOrNull(yield* identity.verifySessionJwt(credential));
        if (reader === null) return false;
        yield* access.requireOrg(
          {
            userId: reader.userId,
            environment: null,
            viaApiKey: false,
            signIn: reader.signIn,
          },
          row.orgId,
          "read",
        );
        return true;
      }
      if (!isLinkToken || row.shareTokenHash === null || row.createdByUserId === null) return false;
      const expected = Buffer.from(row.shareTokenHash, "base64url");
      if (!NodeCrypto.timingSafeEqual(hashToken(credential), expected)) return false;
      const settings = yield* db.run("load-org-settings", (tx) => loadOrgSettings(tx, row.orgId));
      if (!settings.allowPublicShareLinks) return false;
      // A link lasts only as long as its creator could still make it.
      yield* access.requireOrg(
        { userId: row.createdByUserId, environment: null, viaApiKey: false, signIn: null },
        row.orgId,
        "write",
      );
      // Nor does it come back with a creator who left and joined again.
      const { createdByUserId, orgId } = row;
      const [membership] = yield* db.run("find-link-creator", (tx) =>
        tx
          .select({ since: member.createdAt })
          .from(member)
          .where(and(eq(member.userId, createdByUserId), eq(member.organizationId, orgId))),
      );
      return membership !== undefined && row.createdAt >= membership.since;
    });

    return SharedThreads.of({
      create: Effect.fn("SharedThreads.create")(function* (caller, orgId, input, headers) {
        const { visibility, expiresInDays } = input;
        yield* access.requireOrg(caller, orgId, "write");
        if (visibility === "link" && expiresInDays === null) {
          return yield* new CabriCodeValidationError({ detail: "A shared link must expire." });
        }
        if (visibility === "link") {
          const { allowPublicShareLinks, maxShareLinkDays } = yield* db.run(
            "load-org-settings",
            (tx) => loadOrgSettings(tx, orgId),
          );
          if (!allowPublicShareLinks) {
            return yield* new CabriCodeForbiddenError({
              detail: "Public share links are disabled for this organization.",
            });
          }
          if (maxShareLinkDays !== null && (expiresInDays ?? Infinity) > maxShareLinkDays) {
            return yield* new CabriCodeForbiddenError({
              detail: `Public share links in this organization may last at most ${maxShareLinkDays} ${maxShareLinkDays === 1 ? "day" : "days"}.`,
            });
          }
        }
        // Cleaning takes the whole process, so one person may not ask for it without end.
        yield* enforceRateLimit(
          db,
          { bucket: "share-thread", subject: caller.userId, max: 20, windowSeconds: 60 },
          "You are sharing conversations too quickly. Try again in a minute.",
        );
        // Before cleaning, which is the expensive part. The transaction below decides.
        if (!(yield* db.run("count-shared-threads", (tx) => hasRoom(tx, caller.userId)))) {
          return yield* noRoom();
        }
        const content = cleanContent(input.content);
        // Again after cleaning, which can make text longer.
        if (byteLengthOf(content) > SHARED_THREAD_MAX_BYTES) {
          return yield* new CabriCodeValidationError({
            detail: "The conversation is too large to share.",
          });
        }
        const token =
          visibility === "link"
            ? LINK_TOKEN_PREFIX + NodeCrypto.randomBytes(32).toString("base64url")
            : null;
        const created = yield* db.transaction("create-shared-thread", async (tx) => {
          // One at a time for each person, or two requests could both take the last place.
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${caller.userId}, 5))`,
          );
          if (!(await hasRoom(tx, caller.userId))) return null;
          const [inserted] = await tx
            .insert(sharedThreadSnapshots)
            .values({
              orgId,
              environmentId: input.environmentId,
              threadId: input.threadId,
              title: cleanLine(input.title) ?? "Untitled",
              projectTitle: cleanLine(input.projectTitle) ?? "Untitled",
              createdByUserId: caller.userId,
              visibility,
              shareTokenHash: token && hashToken(token).toString("base64url"),
              snapshot: content,
              expiresAt: expiresInDays && sql`now() + make_interval(days => ${expiresInDays}::int)`,
            })
            .returning({ id: sharedThreadSnapshots.id });
          const [row] = await selectMetadata(tx, eq(sharedThreadSnapshots.id, inserted!.id));
          const snapshot = toSummary(row!);
          await recordAudit(tx, {
            action: "shared_thread.created",
            orgId,
            actorUserId: caller.userId,
            targetType: "shared_thread",
            targetId: snapshot.id,
            metadata: { visibility, expiresAt: snapshot.expiresAt },
            headers,
          });
          return snapshot;
        });
        if (created === null) return yield* noRoom();
        return {
          snapshot: created,
          url: `${readerBase}/${created.id}${token === null ? "" : `#${token}`}`,
        };
      }),

      list: Effect.fn("SharedThreads.list")(function* (caller, orgId, query) {
        yield* access.requireOrg(caller, orgId, "read");
        return yield* listActive(db, eq(sharedThreadSnapshots.orgId, orgId), query);
      }),

      revoke: Effect.fn("SharedThreads.revoke")(function* (caller, { orgId, snapshotId }, headers) {
        const { org } = yield* access.requireOrg(caller, orgId, "read");
        const manages = org.role === "owner" || org.role === "admin";
        const outcome = yield* db.transaction("revoke-shared-thread", async (tx) => {
          const row = await lockUnrevoked(tx, snapshotId);
          if (row?.orgId !== orgId) return "missing";
          if (!manages && row.createdByUserId !== caller.userId) return "forbidden";
          await revokeLocked(tx, row, { userId: caller.userId, headers });
          return "revoked";
        });
        if (outcome === "missing") return yield* notFound();
        if (outcome === "forbidden") {
          return yield* new CabriCodeForbiddenError({
            detail: "Only its creator or an administrator can revoke a shared conversation.",
          });
        }
      }),

      read: Effect.fn("SharedThreads.read")(
        function* (snapshotId, authorization) {
          if (!isUuid(snapshotId)) return yield* notFound();
          const matches = and(eq(sharedThreadSnapshots.id, snapshotId), isActive);
          const [row] = yield* db.run("find-shared-thread", (tx) => selectMetadata(tx, matches));
          if (!row || !(yield* opens(row, authorization))) return yield* notFound();
          // Only now: loading it takes long enough to tell strangers that the id exists.
          const [stored] = yield* db.run("read-shared-thread", (tx) =>
            tx
              .select({ content: sharedThreadSnapshots.snapshot })
              .from(sharedThreadSnapshots)
              .where(matches),
          );
          if (!stored?.content) return yield* notFound();
          const summary = toSummary(row);
          return {
            summary:
              row.visibility === "link"
                ? Struct.omit(summary, ["orgId", "environmentId", "threadId"])
                : summary,
            content: stored.content,
          };
        },
        // The org's own refusals say what is wrong with it.
        Effect.catchTags({
          CabriCodeNotFoundError: () => Effect.fail(notFound()),
          CabriCodeForbiddenError: () => Effect.fail(notFound()),
          CabriCodeAuthError: () => Effect.fail(notFound()),
        }),
      ),

      pruneExpired: db
        .run("prune-shared-threads", (tx) =>
          tx
            .update(sharedThreadSnapshots)
            .set({ snapshot: null })
            .where(
              and(
                lte(sharedThreadSnapshots.expiresAt, sql`now()`),
                isNotNull(sharedThreadSnapshots.snapshot),
              ),
            ),
        )
        .pipe(Effect.asVoid, Effect.withSpan("SharedThreads.pruneExpired")),
    });
  }),
);
