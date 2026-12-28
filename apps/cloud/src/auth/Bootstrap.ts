// oxlint-disable effecttsgo/node-builtin-import -- timing-safe comparison has no Effect equivalent.
import * as NodeCrypto from "node:crypto";

import {
  CabriCodeAuthError,
  type CabriCodeBootstrapSetupInput,
  CabriCodeConflictError,
  CabriCodeOrg,
} from "@t3tools/contracts/cabricodeCloud";
import { hashPassword } from "better-auth/crypto";
import { sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { account, user } from "../persistence/auth-schema.ts";
import { type AuditEvent, recordAudit } from "./audit.ts";
import { createOrganization } from "./organizations.ts";

const digest = (value: string) => NodeCrypto.createHash("sha256").update(value).digest();

/** Creates the first account. Closed for good once any user exists. */
export class Bootstrap extends Context.Service<
  Bootstrap,
  {
    readonly setupRequired: Effect.Effect<boolean, CloudDb.CloudDbError>;
    readonly setup: (
      input: CabriCodeBootstrapSetupInput,
      headers: AuditEvent["headers"],
    ) => Effect.Effect<
      CabriCodeOrg,
      CabriCodeAuthError | CabriCodeConflictError | CloudDb.CloudDbError
    >;
  }
>()("@cabricode/cloud/auth/Bootstrap") {}

const hasUser = async (db: CloudDb.CloudDatabase) =>
  (await db.select({ id: user.id }).from(user).limit(1)).length > 0;

export const layer = Layer.effect(
  Bootstrap,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const config = yield* CloudConfig.CloudConfig;
    const setupRequired = db.run("bootstrap-status", hasUser).pipe(Effect.map((exists) => !exists));

    return Bootstrap.of({
      setupRequired,
      setup: Effect.fn("Bootstrap.setup")(function* (input, headers) {
        const configured = Option.map(config.bootstrapSecret, Redacted.value);
        if (
          Option.isNone(configured) ||
          !NodeCrypto.timingSafeEqual(
            digest(configured.value),
            digest(Redacted.value(input.secret)),
          )
        ) {
          return yield* new CabriCodeAuthError({ detail: "The bootstrap secret is not valid." });
        }
        if (!(yield* setupRequired)) return yield* closed;
        const password = yield* Effect.promise(() => hashPassword(Redacted.value(input.password)));
        const org = yield* db.transaction("bootstrap-setup", async (tx) => {
          // Blocks every other insert into `user` too, so a sign-up cannot slip in first.
          await tx.execute(sql`lock table ${user} in share row exclusive mode`);
          if (await hasUser(tx)) return null;
          const userId = NodeCrypto.randomUUID();
          await tx.insert(user).values({
            id: userId,
            name: input.name,
            email: input.email.toLowerCase(),
            // The operator holds the bootstrap secret, which vouches for the address.
            emailVerified: true,
            role: "superadmin",
          });
          await tx.insert(account).values({
            id: NodeCrypto.randomUUID(),
            accountId: userId,
            providerId: "credential",
            userId,
            password,
            updatedAt: CloudDb.utcNow,
          });
          const created = await createOrganization(tx, {
            name: input.organizationName,
            ownerUserId: userId,
          });
          await recordAudit(tx, {
            action: "instance.bootstrapped",
            orgId: created.id,
            actorUserId: userId,
            targetType: "user",
            targetId: userId,
            headers,
          });
          return created;
        });
        if (org === null) return yield* closed;
        return CabriCodeOrg.make({
          id: org.id as CabriCodeOrg["id"],
          name: org.name,
          slug: org.slug,
          role: "owner",
        });
      }),
    });
  }),
);

const closed = new CabriCodeConflictError({ detail: "This instance is already set up." });
